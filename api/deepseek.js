// /api/deepseek.js
// Vercel Serverless Function (Node 18+ has global fetch)

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}

async function readJson(req) {
  if (req.body && typeof req.body === "object") return req.body;
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
    });
  });
}

function pickModel(m) {
  return m === "deepseek-reasoner" ? "deepseek-reasoner" : "deepseek-chat";
}

function safeParseJson(s) {
  if (!s || typeof s !== "string") return null;
  try { return JSON.parse(s); } catch { return null; }
}

async function deepseekChat({ apiKey, model, messages }) {
  const url = "https://api.deepseek.com/chat/completions";
  const body = {
    model,
    messages,
    stream: false,
    temperature: 0.3,
    max_tokens: 1800,
    response_format: { type: "json_object" } // JSON Output
  };

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify(body)
  });

  const text = await resp.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }

  if (!resp.ok) {
    const msg = data?.error?.message || data?.message || text || "DeepSeek API error";
    const err = new Error(msg);
    err.status = resp.status;
    throw err;
  }

  const content = data?.choices?.[0]?.message?.content ?? "";
  return content;
}

function buildSystem(task) {
  // IMPORTANT: JSON mode requires the prompt to contain the word "json" and preferably a schema/example.
  const base =
    "Return ONLY valid json. No markdown. No extra keys. " +
    "Do not reveal chain-of-thought. Provide concise actionable results.";

  if (task === "evaluate_pm_diagnostic") {
    return base + `
You are a PPP Project Manager assessment assistant.
Output json schema:
{
  "evaluation":{
    "score":0,
    "level":"初级|中级|高级",
    "comment":"一句话简评",
    "gaps":[{"taskId":"C-13","nodeId":"C","weakness":"string","courseIds":["C013"]}],
    "recommendedCourses":["C013","C007"],
    "nextSteps":["string","string","string"]
  }
}
Include the word json in your response content (you are in json mode).`;
  }

  if (task === "generate_pm_learning_plan") {
    return base + `
You are a PPP Project Manager learning planner.
Output json schema:
{
  "plan":{
    "items":[
      {"id":"P1","content":"学习内容","taskId":"C-13","priority":"P0|P1|P2","due":"YYYY-MM-DD","courses":["C013"],"notes":"string"}
    ]
  }
}
Rules:
- Base on evaluation gaps, prioritize top gaps.
- Each item must map to a taskId in IPO where possible.
- Due dates should spread within the given days.
Return json only.`;
  }

  if (task === "generate_pm_practice") {
    return base + `
You are a PPP Project Manager practice generator.
Output json schema:
{
  "paper":{
    "id":"PR1",
    "focus":"string",
    "n":8,
    "diff":"auto|easy|hard",
    "questions":[
      {"id":"Q1","type":"single|multi|tf","stem":"string","options":["A","B","C","D"],"answer":[1],"explain":"string","nodeId":"C","taskId":"C-13","courseIds":["C013"],"resourceId":""}
    ]
  }
}
Rules:
- Only single/multi/tf questions.
- Provide correct answers and explanations.
- Keep questions tied to PPP PM tasks.
Return json only.`;
  }

  if (task === "generate_pm_questions") {
    return base + `
You are a question bank builder for PPP Project Manager.
Output json schema:
{
  "questions":[
    {"id":"QX","type":"single|multi|tf","stem":"string","options":["A","B","C","D"],"answer":[1],"explain":"string","nodeId":"A","taskId":"A-3","courseIds":["C002"],"resourceId":""}
  ]
}
Rules:
- Only objective questions (single/multi/tf).
- Must cover provided nodes/tasks.
Return json only.`;
  }

  return base + " Return json only.";
}

function buildUser(task, payload) {
  // Keep it explicit and include “json” word.
  if (task === "evaluate_pm_diagnostic") {
    return `json
Given:
score=${payload.score}, right=${payload.right}, total=${payload.total}
wrong_questions=${JSON.stringify(payload.wrong||[])}
gaps_seed=${JSON.stringify(payload.gaps||[])}
course_catalog=${JSON.stringify(payload.courseCatalog||[])}
resources=${JSON.stringify(payload.resources||[])}
Generate evaluation with recommendedCourses and nextSteps.`;
  }

  if (task === "generate_pm_learning_plan") {
    return `json
profile=${JSON.stringify(payload.profile||{})}
evaluation=${JSON.stringify(payload.evaluation||{})}
days=${payload.days}, intensity=${payload.intensity}, note=${payload.note||""}
ipo=${JSON.stringify(payload.ipo||{})}
courseCatalog=${JSON.stringify(payload.courseCatalog||[])}
Generate plan.items with due dates and priorities.`;
  }

  if (task === "generate_pm_practice") {
    return `json
profile=${JSON.stringify(payload.profile||{})}
focusText=${payload.focusText}
n=${payload.n}, diff=${payload.diff}
evaluation=${JSON.stringify(payload.evaluation||{})}
ipo=${JSON.stringify(payload.ipo||{})}
courseCatalog=${JSON.stringify(payload.courseCatalog||[])}
Generate paper with objective questions and explanations.`;
  }

  if (task === "generate_pm_questions") {
    return `json
n=${payload.n}
nodes=${JSON.stringify(payload.nodes||[])}
tasks=${JSON.stringify(payload.tasks||[])}
Generate questions array.`;
  }

  return `json payload=${JSON.stringify(payload||{})}`;
}

module.exports = async (req, res) => {
  // CORS basic
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  if (req.method === "OPTIONS") return res.end();
  if (req.method !== "POST") return send(res, 405, { error: "Method Not Allowed" });

  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) return send(res, 500, { error: "Missing DEEPSEEK_API_KEY in Vercel env" });

  let body;
  try { body = await readJson(req); }
  catch { return send(res, 400, { error: "Invalid JSON body" }); }

  const task = String(body.task || "");
  const payload = body.payload || {};
  const model = pickModel(body.model);

  const system = buildSystem(task);
  const user = buildUser(task, payload);

  try {
    const messages = [
      { role: "system", content: system },
      { role: "user", content: user }
    ];

    let content = await deepseekChat({ apiKey, model, messages });
    let parsed = safeParseJson(content);

    // One retry if parsing fails
    if (!parsed) {
      const messages2 = [
        { role: "system", content: system + " IMPORTANT: return non-empty valid json now." },
        { role: "user", content: user }
      ];
      content = await deepseekChat({ apiKey, model, messages: messages2 });
      parsed = safeParseJson(content);
    }

    if (!parsed) return send(res, 502, { error: "Model did not return valid JSON", raw: content || "" });

    // normalize wrappers
    if (task === "evaluate_pm_diagnostic") return send(res, 200, parsed);
    if (task === "generate_pm_learning_plan") return send(res, 200, parsed);
    if (task === "generate_pm_practice") return send(res, 200, parsed);
    if (task === "generate_pm_questions") return send(res, 200, parsed);

    return send(res, 200, parsed);
  } catch (e) {
    return send(res, e.status || 500, { error: e.message || "Server error" });
  }
};
