// /api/deepseek.js
// Vercel Serverless Function (Node 18+ has global fetch)

function json(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}

function getBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  // If body is not pre-parsed, try to parse raw
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(e);
      }
    });
  });
}

function clamp(n, min, max) {
  const x = Number(n);
  if (!Number.isFinite(x)) return min;
  return Math.max(min, Math.min(max, x));
}

function pickModel(model) {
  return model === "deepseek-reasoner" ? "deepseek-reasoner" : "deepseek-chat";
}

function buildPrompts(task) {
  // IMPORTANT: JSON mode needs the word "json" in prompt. (DeepSeek docs)
  // Also keep output strictly JSON for reliable parsing.
  const schemas = {
    diagnostic: `{
  "quiz": {
    "title": "string",
    "topic": "string",
    "questions": [
      {
        "id": "q1",
        "type": "mcq|short",
        "stem": "string",
        "choices": ["A", "B", "C", "D"] // only for mcq
      }
    ]
  }
}`,
    evaluation: `{
  "evaluation": {
    "overall_score": 0,
    "level": "beginner|intermediate|advanced",
    "summary": "string",
    "strengths": ["string"],
    "gaps": [{"area":"string","evidence":"string","fix":"string"}],
    "recommended_resources": [{"title":"string","url":"string","why":"string","level":"beginner|intermediate|advanced"}],
    "next_steps": ["string"],
    "suggested_pace": "string"
  }
}`,
    course: `{
  "course_plan": {
    "course": {
      "title":"string",
      "goal":"string",
      "overview":"string",
      "modules":[
        {
          "id":"m1",
          "title":"string",
          "objective":"string",
          "lessons":[
            {"id":"l1","title":"string","objective":"string","estimated_minutes":30,"checkpoint":"string"}
          ]
        }
      ]
    }
  }
}`,
    practice: `{
  "practice_set": {
    "id":"set1",
    "title":"string",
    "level":"beginner|intermediate|advanced|auto",
    "focus":"string",
    "items":[
      {
        "id":"p1",
        "type":"short|mcq",
        "question":"string",
        "hints":["string"],
        "answer":"string",
        "steps":["string"],
        "rubric":"string"
      }
    ]
  }
}`
  };

  const baseRules = [
    "You are a rigorous but friendly teaching assistant.",
    "Return ONLY valid json. Do not include markdown. Do not include extra keys outside schema.",
    "Do not reveal chain-of-thought. Provide concise results only."
  ].join(" ");

  if (task === "generate_diagnostic") {
    return {
      system: `${baseRules} The user needs a diagnostic quiz. Output json strictly in this schema:\n${schemas.diagnostic}\nThe output must be valid json.`,
      format: "diagnostic"
    };
  }

  if (task === "evaluate_diagnostic") {
    return {
      system: `${baseRules} The user needs an evaluation report. Output json strictly in this schema:\n${schemas.evaluation}\nRules: score 0-100; give evidence-based gaps; recommendations should prefer the given resource_library items if relevant; urls must be https if provided.`,
      format: "evaluation"
    };
  }

  if (task === "generate_course") {
    return {
      system: `${baseRules} The user needs a course plan. Output json strictly in this schema:\n${schemas.course}\nRules: modules/lessons must be practical; checkpoints measurable; keep it aligned to the topic and goal; avoid over-advanced content.`,
      format: "course"
    };
  }

  if (task === "expand_course") {
    return {
      system: `${baseRules} The user provides an existing course plan and wants more detailed lessons/checkpoints. Output json strictly in this schema:\n${schemas.course}\nRules: keep module titles stable; refine lesson objectives & checkpoints; keep estimated_minutes reasonable.`,
      format: "course"
    };
  }

  if (task === "generate_practice") {
    return {
      system: `${baseRules} The user needs a personalized practice set. Output json strictly in this schema:\n${schemas.practice}\nRules: match level; focus on the given weak areas; include hints and stepwise solution; keep questions self-contained.`,
      format: "practice"
    };
  }

  return null;
}

async function deepseekChat({ apiKey, model, messages, jsonMode }) {
  const url = "https://api.deepseek.com/chat/completions"; // DeepSeek official endpoint
  const body = {
    model,
    messages,
    stream: false,
    temperature: 0.3,
    max_tokens: 1800
  };

  if (jsonMode) {
    body.response_format = { type: "json_object" };
  }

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
    err.payload = data;
    throw err;
  }

  const content = data?.choices?.[0]?.message?.content ?? "";
  return { raw: data, content };
}

function safeParseJson(s) {
  if (!s || typeof s !== "string") return null;
  try { return JSON.parse(s); } catch { return null; }
}

module.exports = async (req, res) => {
  // Basic CORS (optional). For stricter control, set ALLOWED_ORIGINS in Vercel.
  const allowed = process.env.ALLOWED_ORIGINS;
  const origin = req.headers.origin || "";
  if (allowed) {
    const ok = allowed.split(",").map(s=>s.trim()).filter(Boolean).includes(origin);
    res.setHeader("Access-Control-Allow-Origin", ok ? origin : "null");
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");

  if (req.method === "OPTIONS") return res.end();
  if (req.method !== "POST") return json(res, 405, { error: "Method Not Allowed" });

  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) return json(res, 500, { error: "Missing DEEPSEEK_API_KEY in server environment" });

  let body;
  try {
    body = await getBody(req);
  } catch (e) {
    return json(res, 400, { error: "Invalid JSON body" });
  }

  const task = String(body.task || "");
  const payload = body.payload || {};
  const model = pickModel(body.model);

  const promptCfg = buildPrompts(task);
  if (!promptCfg) return json(res, 400, { error: "Unknown task" });

  // Build user message for each task
  const user = (() => {
    const topic = String(payload.topic || "");
    if (task === "generate_diagnostic") {
      const n = clamp(payload.n, 6, 14);
      const goal = String(payload.goal || "");
      return `Generate a diagnostic quiz.\nTopic: ${topic}\nGoal: ${goal}\nNumber of questions: ${n}\nMix: mcq and short answers.`;
    }
    if (task === "evaluate_diagnostic") {
      return `Evaluate student answers.\nTopic: ${topic}\nGoal: ${String(payload.goal || "")}\nQuiz: ${JSON.stringify(payload.quiz || {})}\nStudentAnswers: ${JSON.stringify(payload.answers || {})}\nresource_library: ${JSON.stringify(payload.resource_library || [])}\nRemember: output json only.`;
    }
    if (task === "generate_course") {
      return `Create a course plan.\nTopic: ${topic}\nGoal: ${String(payload.goal || "")}\nWeeks: ${clamp(payload.weeks, 1, 24)}\nHoursPerWeek: ${clamp(payload.hoursPerWeek, 1, 20)}\nConstraints: ${String(payload.constraints || "")}\nEvaluation(optional): ${JSON.stringify(payload.evaluation || null)}\nOutput json only.`;
    }
    if (task === "expand_course") {
      return `Refine the course plan with more detailed lessons and checkpoints.\nTopic: ${String(payload.topic || "")}\nGoal: ${String(payload.goal || "")}\nExistingCoursePlan: ${JSON.stringify(payload.course_plan || {})}\nOutput json only.`;
    }
    if (task === "generate_practice") {
      return `Generate a practice set.\nTopic: ${topic}\nFocus: ${String(payload.focus || "")}\nNumber: ${clamp(payload.n, 4, 16)}\nDifficulty: ${String(payload.difficulty || "auto")}\nLevelHint: ${String(payload.level_hint || "auto")}\nOutput json only.`;
    }
    return JSON.stringify(payload || {});
  })();

  const messages = [
    { role: "system", content: promptCfg.system },
    { role: "user", content: user }
  ];

  const jsonMode = true; // all tasks expect json

  try {
    // Retry once if JSON mode returns empty content sometimes
    let out = await deepseekChat({ apiKey, model, messages, jsonMode });
    let parsed = safeParseJson(out.content);

    if (!parsed) {
      // small retry with a nudged prompt
      const messages2 = [
        { role: "system", content: promptCfg.system + " IMPORTANT: return non-empty json now." },
        { role: "user", content: user }
      ];
      out = await deepseekChat({ apiKey, model, messages: messages2, jsonMode });
      parsed = safeParseJson(out.content);
    }

    if (!parsed) {
      return json(res, 502, { error: "Model did not return valid JSON", raw: out.content || "" });
    }

    return json(res, 200, parsed);
  } catch (e) {
    return json(res, e.status || 500, { error: e.message || "Server error" });
  }
};
