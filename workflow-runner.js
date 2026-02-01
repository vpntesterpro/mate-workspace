const GATEWAY_URL = process.env.GATEWAY_URL || "http://127.0.0.1:18789";
const TOKEN = process.env.GATEWAY_TOKEN;

if (!TOKEN) {
  console.error("ERROR: Set GATEWAY_TOKEN environment variable");
  console.error("Usage: GATEWAY_TOKEN=xxx node workflow-runner.js <workflowId> <specFile>");
  process.exit(1);
}

const [workflowId, specFile] = process.argv.slice(2);

if (!workflowId) {
  console.error("Usage: node workflow-runner.js <workflowId> <specFile>");
  console.error("Example: node workflow-runner.js task-1 tasks/task-1/spec.md");
  process.exit(1);
}

if (!specFile) {
  console.error("Error: specFile is required");
  console.error("Usage: node workflow-runner.js <workflowId> <specFile>");
  console.error("Example: node workflow-runner.js task-1 tasks/task-1/spec.md");
  process.exit(1);
}

// Verify spec file exists
const fs = require('fs');
if (!fs.existsSync(specFile)) {
  console.error(`Error: Spec file not found: ${specFile}`);
  process.exit(1);
}

const sessionKey = `wf:${workflowId}`;
console.log(`\n🚀 Starting workflow: ${workflowId}`);
console.log(`📋 Spec: ${specFile}`);
console.log(`🔑 Session: ${sessionKey}\n`);

async function callAgent(agentId, prompt, instructions = null, timeoutMs = 15 * 60 * 1000) {
  let fullPrompt = prompt;
  if (instructions) {
    fullPrompt = `${instructions}\n\n${prompt}`;
  }

  const body = {
    model: "zai/glm-4.7",
    input: fullPrompt,
  };

  // Timeout for individual agent calls (15 minutes default)
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${GATEWAY_URL}/v1/responses`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        "x-moltbot-session-key": sessionKey,
        "x-moltbot-agent-id": agentId,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (!res.ok) {
      const error = await res.json();
      throw new Error(`Agent call failed: ${JSON.stringify(error)}`);
    }

    const json = await res.json();
    const text = extractText(json);
    return { json, text };
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError') {
      throw new Error(`${agentId} agent timed out after ${timeoutMs / 60000} minutes`);
    }
    throw err;
  }
}

function extractText(response) {
  // OpenResponses format: output -> message -> content parts -> output_text
  const out = response.output ?? [];
  for (const item of out) {
    if (item?.type === "message") {
      const parts = item.content ?? [];
      const texts = parts
        .filter((p) => p?.type === "output_text")
        .map((p) => p.text)
        .filter(Boolean);
      if (texts.length) return texts.join("");
    }
  }
  // Fallbacks for different response formats
  return response.output_text ?? response.text ?? JSON.stringify(response);
}

function extractJsonObject(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`No JSON found in response: ${text.substring(0, 200)}...`);
  }
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    throw new Error(`Invalid JSON: ${err.message}`);
  }
}

async function parseWithRetry(agentType, text, promptBuilder) {
  let lastError;

  // First attempt
  try {
    return extractJsonObject(text);
  } catch (err) {
    lastError = err;
    console.log(`⚠️ First parse attempt failed for ${agentType}: ${err.message}`);
  }

  // Retry with strict JSON instruction
  console.log(`🔄 Retrying ${agentType} with strict JSON instruction...`);
  const retryPrompt = promptBuilder() + `\n\nIMPORTANT: Return ONLY valid JSON. No prose, no markdown code blocks, no explanation. Just the JSON object.`;
  const retryResult = await callAgent(
    agentType === "coder" ? "coder" : "reviewer",
    retryPrompt,
    agentType === "coder"
      ? "You are a CODING agent. Always return ONLY valid JSON responses."
      : "You are a REVIEW agent. Always return ONLY valid JSON responses."
  );

  try {
    return extractJsonObject(retryResult.text);
  } catch (err) {
    console.log(`❌ Second parse attempt failed for ${agentType}: ${err.message}`);
    throw new Error(`JSON parsing failed twice for ${agentType}. Last error: ${err.message}. Original error: ${lastError.message}`);
  }
}

function readSpecFile(specFilePath) {
  try {
    return fs.readFileSync(specFilePath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read spec file ${specFilePath}: ${err.message}`);
  }
}

function buildCoderPrompt(context, specContent) {
  let prompt = `# Task Specification

--- SPEC FILE START ---
${specContent}
--- SPEC FILE END ---

`;

  if (context.iterations.length > 0) {
    const reviewerIterations = context.iterations.filter(i => i.agent === "reviewer");
    
    if (reviewerIterations.length > 0) {
      const lastReviewer = reviewerIterations[reviewerIterations.length - 1];
      
      prompt += `# Previous Reviewer Feedback

${lastReviewer.parsed.notes}

`;
      
      if (lastReviewer.parsed.requested_changes) {
        prompt += `Requested Changes:
${lastReviewer.parsed.requested_changes}

`;
      }
    }
  }

  prompt += `# Instructions

1. Read the task specification above carefully
2. Implement the solution according to the requirements
3. Address any feedback from previous reviews if provided
4. Return ONLY JSON with your result

Response format:
{"signal":"done|blocked","notes":"...","artifact":"..."}

Implement the solution now.`;

  return prompt;
}

function buildReviewerPrompt(context, specContent) {
  const lastCoderIteration = [...context.iterations].reverse().find(i => i.agent === "coder");
  
  if (!lastCoderIteration) {
    throw new Error("No coder output to review");
  }

  let prompt = `# Task Specification

--- SPEC FILE START ---
${specContent}
--- SPEC FILE END ---

# Implementation to Review

${lastCoderIteration.output}

`;

  prompt += `# Instructions

1. Review the implementation against the specification above
2. Check for correctness, edge cases, error handling
3. Verify all acceptance criteria are met
4. Return ONLY JSON with your review

Response format:
{"signal":"approve|revise|blocked","notes":"...","requested_changes":"..."}

Provide your review now.`;

  return prompt;
}

async function sendNotification(workflowId, result) {
  // Send notification to main agent (me) via HTTP API
  const agentMessage = result.status === 'done'
    ? `Workflow ${workflowId} complete (${result.iterations} iterations). Ready to review results.`
    : `Workflow ${workflowId} ${result.status}: ${result.error || 'Unknown error'}. Needs investigation.`;

  try {
    // Notify main agent via HTTP API (same way workflow calls coder/reviewer)
    const agentRes = await fetch(`${GATEWAY_URL}/v1/responses`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
        'x-moltbot-agent-id': 'main',
        'x-moltbot-session-key': `workflow-notify:${workflowId}`,
      },
      body: JSON.stringify({
        model: 'zai/glm-4.7',
        input: `[WORKFLOW NOTIFICATION]\n\n${agentMessage}\n\nWorkflow ID: ${workflowId}\nStatus: ${result.status}\nCompleted: ${result.completedAt}`,
      }),
    });

    if (agentRes.ok) {
      console.log(`\n📬 Agent notified via HTTP API`);
    } else {
      const error = await agentRes.json();
      console.log(`\n⚠️ Failed to notify agent: ${agentRes.status} - ${JSON.stringify(error)}`);
    }

    console.log(`✅ Notification sent to agent`);
  } catch (err) {
    console.log(`\n⚠️ Notification error: ${err.message}`);
  }
}

async function saveResult(workflowId, result) {
  const fsPromises = require('fs').promises;
  const path = require('path');

  const resultsFile = path.join(process.env.HOME, 'clawd', 'workflow-results.json');

  let results = {};
  try {
    const data = await fsPromises.readFile(resultsFile, 'utf8');
    results = JSON.parse(data);
  } catch {
    // File doesn't exist yet
  }

  results[workflowId] = {
    ...result,
    completedAt: new Date().toISOString(),
  };

  await fsPromises.writeFile(resultsFile, JSON.stringify(results, null, 2));
  console.log(`\n💾 Result saved to: ${resultsFile}`);

  // Send automatic notification
  await sendNotification(workflowId, result);
}

async function runWorkflow(specFilePath) {
  const context = {
    spec_file: specFilePath,
    iterations: [],
  };

  let iteration = 0;
  const maxIterations = 10;

  const coderInstructions = "You are a CODING agent. Always return ONLY valid JSON responses with the format: {\"signal\":\"done|blocked\",\"notes\":\"...\",\"artifact\":\"...\"}";
  const reviewerInstructions = "You are a REVIEW agent. Always return ONLY valid JSON responses with the format: {\"signal\":\"approve|revise|blocked\",\"notes\":\"...\",\"requested_changes\":\"...\"}";

  while (iteration++ < maxIterations) {
    console.log(`\n--- Iteration ${iteration} ---`);

    // Read spec file at start of each iteration (in case it was updated)
    const specContent = readSpecFile(specFilePath);
    console.log(`📄 Spec file loaded (${specContent.length} bytes)`);

    // 1. Coder phase
    console.log("👨‍💻 Calling coder agent...");
    const coderPrompt = buildCoderPrompt(context, specContent);
    let coder;
    try {
      coder = await callAgent("coder", coderPrompt, coderInstructions);
    } catch (err) {
      console.log("\n🚫 STUCK: Coder agent timed out or failed");
      console.log("Error:", err.message);
      await saveResult(workflowId, {
        status: "stuck",
        error: `Coder agent ${err.message}`,
        iterations: iteration,
        context
      });
      return;
    }

    console.log("📝 Coder output (first 500 chars):");
    console.log(coder.text.substring(0, 500) + (coder.text.length > 500 ? "..." : ""));

    let coderSignal;
    try {
      coderSignal = await parseWithRetry("coder", coder.text, () => coderPrompt);
      console.log("✅ Coder signal:", coderSignal);
    } catch (err) {
      console.log("\n🚫 BLOCKED: Could not parse coder JSON after retries");
      console.log("Error:", err.message);
      await saveResult(workflowId, {
        status: "blocked",
        error: "JSON parse failed",
        coderOutput: coder.text.substring(0, 1000)
      });
      return;
    }

    // Track coder iteration
    context.iterations.push({
      agent: "coder",
      signal: coderSignal.signal,
      output: coder.text,
      parsed: coderSignal,
    });

    if (coderSignal.signal === "blocked") {
      console.log("\n🚫 BLOCKED:", coderSignal.notes);
      await saveResult(workflowId, { status: "blocked", context });
      return;
    }

    // Re-read spec file for reviewer (in case coder updated it)
    const specContentForReviewer = readSpecFile(specFilePath);

    // 2. Reviewer phase
    console.log("\n👩‍💻 Calling reviewer agent...");
    const reviewerPrompt = buildReviewerPrompt(context, specContentForReviewer);
    let reviewer;
    try {
      reviewer = await callAgent("reviewer", reviewerPrompt, reviewerInstructions);
    } catch (err) {
      console.log("\n🚫 STUCK: Reviewer agent timed out or failed");
      console.log("Error:", err.message);
      await saveResult(workflowId, {
        status: "stuck",
        error: `Reviewer agent ${err.message}`,
        iterations: iteration,
        context
      });
      return;
    }

    console.log("📝 Reviewer output (first 500 chars):");
    console.log(reviewer.text.substring(0, 500) + (reviewer.text.length > 500 ? "..." : ""));

    let reviewSignal;
    try {
      reviewSignal = await parseWithRetry("reviewer", reviewer.text, () => reviewerPrompt);
      console.log("✅ Reviewer signal:", reviewSignal);
    } catch (err) {
      console.log("\n🚫 BLOCKED: Could not parse reviewer JSON after retries");
      console.log("Error:", err.message);
      // Reviewer parse failure → trigger revise cycle
      console.log("\n🔄 Triggering revise cycle due to reviewer parse failure");
      reviewSignal = {
        signal: "revise",
        notes: "Reviewer response was unclear - please clarify",
        requested_changes: "Please restate your implementation more clearly with better structure."
      };
    }

    // Track reviewer iteration
    context.iterations.push({
      agent: "reviewer",
      signal: reviewSignal.signal,
      output: reviewer.text,
      parsed: reviewSignal,
    });

    // 3. Decision
    if (reviewSignal.signal === "approve") {
      console.log("\n✅ WORKFLOW COMPLETE");
      console.log("Result:", JSON.stringify({ coder: coderSignal, reviewer: reviewSignal }, null, 2));
      await saveResult(workflowId, {
        status: "done",
        iterations: iteration,
        context,
      });
      return;
    }

    if (reviewSignal.signal === "blocked") {
      console.log("\n🚫 BLOCKED:", reviewSignal.notes);
      await saveResult(workflowId, {
        status: "blocked",
        iterations: iteration,
        context,
      });
      return;
    }

    // 4. Continue for revise cycle
    if (reviewSignal.signal === "revise") {
      console.log("\n🔄 Reviewer requested changes");
      console.log("Feedback:", reviewSignal.requested_changes);
      continue; // Next iteration - buildCoderPrompt will include latest feedback
    }
  }

  throw new Error("❌ Max iterations reached without completion");
}

(async () => {
  const startTime = Date.now();

  try {
    await runWorkflow(specFile);
    const duration = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`\n⏱️ Workflow completed in ${duration}s`);

  } catch (err) {
    console.error("\n❌ Workflow failed:", err.message);
    console.error(err.stack);

    // Send error notification
    await sendNotification(workflowId, {
      status: 'error',
      error: err.message,
      completedAt: new Date().toISOString()
    });

    process.exit(1);
  }
})();
