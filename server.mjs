// Gemini MCP connector for Claude — v2
// Node.js server for a VPS behind Cloudflare Tunnel. No dependencies.
//
// Auth: OAuth 2.1 (Dynamic Client Registration + PKCE S256). Claude registers itself,
//       you approve once on a login page with your admin password.
//
// Tools: generate_image, check_image, generate_video, check_video, ask_gemini, check_answer, list_jobs
//
// Routes:
//   POST /mcp                                     MCP endpoint (Bearer token required)
//   GET  /.well-known/oauth-protected-resource    RFC 9728 metadata
//   GET  /.well-known/oauth-authorization-server  RFC 8414 metadata
//   POST /register                                RFC 7591 dynamic client registration
//   GET|POST /authorize                           login / consent page
//   POST /token                                   code + refresh_token grants
//   GET  /files/<name>                            generated files (unguessable names)
//   GET  /healthz
//
// CLI: node server.mjs hash-password   (reads a password on stdin, prints its hash)

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------- password hashing (also used by install.sh)

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt.${salt.toString("hex")}.${hash.toString("hex")}`;
}
function verifyPassword(pw, stored) {
  const [alg, saltHex, hashHex] = String(stored || "").split(".");
  if (alg !== "scrypt" || !saltHex || !hashHex) return false;
  const hash = crypto.scryptSync(String(pw), Buffer.from(saltHex, "hex"), 32, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(hash, Buffer.from(hashHex, "hex"));
}

if (process.argv[2] === "hash-password") {
  let input = "";
  for await (const c of process.stdin) input += c;
  const pw = input.replace(/\r?\n$/, "");
  if (pw.length < 10) {
    console.error("Password must be at least 10 characters");
    process.exit(1);
  }
  console.log(hashPassword(pw));
  process.exit(0);
}

// ---------------------------------------------------------------- config

const PORT = Number(process.env.PORT || 8080);
const DATA = process.env.DATA_DIR || "/data";
const FILES = path.join(DATA, "files");
const JOBS = path.join(DATA, "jobs");
const OAUTH_DB = path.join(DATA, "oauth.json");
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const MCP_URL = `${PUBLIC_URL}/mcp`;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH;
const IMAGE_WAIT_MS = Number(process.env.IMAGE_WAIT_MS || 55_000); // stay under Cloudflare's 100 s
const FILE_RETENTION_DAYS = Number(process.env.FILE_RETENTION_DAYS || 0); // 0 = keep files forever
const SKILLS_DIR = process.env.SKILLS_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), "skills");
const ACCESS_TTL = 60 * 60 * 1000; // 1 h
const REFRESH_TTL = 30 * 24 * 60 * 60 * 1000; // 30 days, rotated on use
const ALLOWED_REDIRECTS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  ...String(process.env.EXTRA_REDIRECT_URIS || "").split(",").map((s) => s.trim()).filter(Boolean),
];

if (!GEMINI_API_KEY || !ADMIN_PASSWORD_HASH) {
  console.error("GEMINI_API_KEY and ADMIN_PASSWORD_HASH must be set");
  process.exit(1);
}

const GEMINI = process.env.GEMINI_BASE || "https://generativelanguage.googleapis.com/v1beta";
const SERVER_INFO = { name: "gemini-media", version: "2.0.0" };
const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]; // legacy: initialize handshake
const MODERN = ["2026-07-28"]; // stateless: version and capabilities in every request's _meta
const SKILLS_EXT = "io.modelcontextprotocol/skills";
const K = {
  version: "io.modelcontextprotocol/protocolVersion",
  caps: "io.modelcontextprotocol/clientCapabilities",
  serverInfo: "io.modelcontextprotocol/serverInfo",
};
const INSTRUCTIONS =
  "Image and video generation via Google Gemini, plus ask_gemini for a second opinion in text. Images usually return inline; " +
  "if generate_image or ask_gemini returns a job_id, call check_image / check_answer later. Videos are async: generate_video → " +
  "wait → check_video. list_jobs finds lost job ids. Image inputs must be http(s) URLs that return the image itself; " +
  "for a photo the user attached, use this server's photos-for-gemini skill.";
const MIME_EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "video/mp4": "mp4" };
const EXT_MIME = Object.fromEntries(Object.entries(MIME_EXT).map(([m, e]) => [e, m]));

const IMAGE_MODELS = {
  "nano-banana-3": "gemini-nano-banana-3", // default: newest, most precise edits, transparent backgrounds
  "nano-banana-2.1": "gemini-nano-banana-2.1", // previous default: fast, good typography
  "nano-banana-pro": "gemini-3-pro-image", // best quality, slower, pricier
  "nano-banana-lite": "gemini-3.1-flash-lite-image", // cheapest, 1K only
};
const DEFAULT_IMAGE_MODEL = "nano-banana-3";
const VIDEO_MODEL = "gemini-omni-1.1-flash";

const TEXT_MODELS = {
  flash: "gemini-3.8-flash", // default: fast, cheap, good for most second opinions
  argon: "gemini-4-argon", // flagship reasoning model: slower, pricier, for hard questions
  "flash-lite": "gemini-3.5-flash-lite", // cheapest, for quick checks
};
const ASK_SYSTEM =
  "You are Gemini. Another AI assistant (Claude) is consulting you for an independent second opinion on behalf of its user. " +
  "Answer directly and concisely. If context is provided, review it critically: say plainly where you disagree, " +
  "what looks wrong, risky or missing, and what you would do differently. Say how confident you are. " +
  "Answer in the language of the question.";

// ---------------------------------------------------------------- tools

const TOOLS = [
  {
    name: "generate_image",
    description:
      "Generate or edit an image with Google's Nano Banana models. Usually returns the image inline plus a permanent link. " +
      "If generation takes longer than ~55 s it returns a job_id instead — then call check_image with it. " +
      "To edit, pass image(s) in reference_images, or previous_interaction_id from an earlier result to refine it.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What to create or how to change the reference images." },
        model: { type: "string", enum: Object.keys(IMAGE_MODELS), default: DEFAULT_IMAGE_MODEL },
        aspect_ratio: {
          type: "string",
          enum: ["1:1", "3:2", "2:3", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"],
          default: "1:1",
        },
        image_size: { type: "string", enum: ["1K", "2K", "4K"], default: "1K" },
        transparent_background: {
          type: "boolean",
          default: false,
          description: "Nano Banana 3 only: return a PNG with a transparent background (stickers, icons, logos).",
        },
        reference_images: {
          type: "array",
          items: { type: "string" },
          description: "Public image URLs (or links returned by this server) to edit or use as references.",
        },
        previous_interaction_id: {
          type: "string",
          description: "interaction_id from an earlier generate_image result, to keep refining that image.",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "check_image",
    description: "Get the result of an image job that generate_image returned as still running. Returns the image(s) inline when done.",
    inputSchema: { type: "object", properties: { job_id: { type: "string" } }, required: ["job_id"] },
  },
  {
    name: "generate_video",
    description:
      "Start a video generation job with Gemini Omni Flash (video with native audio). Returns a job_id immediately; " +
      "generation takes one to several minutes. Call check_video with the job_id to get the .mp4 link. " +
      "Pass image_url to animate an image, or previous_interaction_id to edit/extend a previous video.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Scene, camera movement, lighting, mood, sound. Or the edit to apply to the previous video.",
        },
        aspect_ratio: { type: "string", enum: ["16:9", "9:16"], default: "16:9" },
        resolution: { type: "string", enum: ["360p", "720p", "1080p", "4k"], default: "720p" },
        image_url: { type: "string", description: "Optional starting image (public URL or a link from generate_image)." },
        previous_interaction_id: { type: "string", description: "interaction_id from a finished video, to edit or extend it." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "check_video",
    description: "Check a video job started by generate_video. Returns status, and the .mp4 link when done.",
    inputSchema: { type: "object", properties: { job_id: { type: "string" } }, required: ["job_id"] },
  },
  {
    name: "ask_gemini",
    description:
      "Ask Google Gemini a question in text, for example to get a second opinion on an answer, a plan, code or a draft. " +
      "Put the material to review in context. Set google_search to let Gemini search the web and return sources. " +
      "image_urls lets Gemini look at images (public URLs or links returned by this server). " +
      "Usually answers directly; if it takes longer than ~55 s it returns a job_id — then call check_answer. " +
      "Pass previous_interaction_id from an earlier answer to ask a follow-up in the same conversation.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "What to ask Gemini." },
        context: {
          type: "string",
          description: "Optional material for Gemini to consider or critique (a draft, an analysis, code, a plan).",
        },
        model: { type: "string", enum: Object.keys(TEXT_MODELS), default: "flash" },
        google_search: { type: "boolean", default: false, description: "Let Gemini search Google and cite sources." },
        image_urls: {
          type: "array",
          items: { type: "string" },
          description: "Optional images for Gemini to look at: public URLs or links returned by this server.",
        },
        previous_interaction_id: {
          type: "string",
          description: "interaction_id from an earlier ask_gemini answer, to continue that conversation.",
        },
      },
      required: ["question"],
    },
  },
  {
    name: "check_answer",
    description: "Get the result of an ask_gemini job that was returned as still running.",
    inputSchema: { type: "object", properties: { job_id: { type: "string" } }, required: ["job_id"] },
  },
  {
    name: "list_jobs",
    description: "List recent image, video and answer jobs (newest first) with status, prompt and links. Use it to find a job_id you lost.",
    inputSchema: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["image", "video", "answer", "all"], default: "all" },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
    },
  },
];

async function callTool(name, args) {
  switch (name) {
    case "generate_image":
      return generateImage(args);
    case "check_image":
      return checkImage(args);
    case "generate_video":
      return startVideo(args);
    case "check_video":
      return checkVideo(args);
    case "ask_gemini":
      return askGemini(args);
    case "check_answer":
      return checkAnswer(args);
    case "list_jobs":
      return listJobs(args);
    default:
      throw rpcError(-32602, `Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------- jobs (state on disk)

const jobFile = (id) => path.join(JOBS, `${id}.json`);
const validId = (id) => /^[0-9a-f-]{36}$/.test(id || "");

async function saveJob(job) {
  const tmp = jobFile(job.id) + ".tmp";
  await fsp.writeFile(tmp, JSON.stringify(job));
  await fsp.rename(tmp, jobFile(job.id));
}
async function loadJob(id) {
  if (!validId(id)) return null;
  try {
    return JSON.parse(await fsp.readFile(jobFile(id), "utf8"));
  } catch {
    return null;
  }
}

function startJob(type, params, worker) {
  const job = { id: crypto.randomUUID(), type, status: "running", created: new Date().toISOString(), params };
  const done = (async () => {
    await saveJob(job);
    try {
      const output = await worker(job, (stage) => saveJob({ ...job, stage }));
      const fin = { ...job, status: "complete", finished: new Date().toISOString(), output };
      await saveJob(fin);
      return fin;
    } catch (e) {
      console.error(`${type} job ${job.id} failed:`, e);
      const fin = { ...job, status: "errored", finished: new Date().toISOString(), error: String(e.message || e) };
      await saveJob(fin);
      return fin;
    }
  })();
  return { job, done };
}

async function listJobs({ type = "all", limit = 10 }) {
  const names = (await fsp.readdir(JOBS)).filter((f) => f.endsWith(".json"));
  const jobs = [];
  for (const f of names) {
    try {
      jobs.push(JSON.parse(await fsp.readFile(path.join(JOBS, f), "utf8")));
    } catch {}
  }
  const rows = jobs
    .filter((j) => type === "all" || j.type === type)
    .sort((a, b) => (a.created < b.created ? 1 : -1))
    .slice(0, Math.min(Math.max(limit, 1), 50))
    .map((j) => ({
      job_id: j.id,
      type: j.type,
      status: j.status,
      created: j.created,
      prompt: (j.params?.prompt || "").slice(0, 120),
      links: j.output?.links || (j.output?.link ? [j.output.link] : undefined),
      error: j.error,
    }));
  return text({ jobs: rows });
}

// ---------------------------------------------------------------- images

async function generateImage(args) {
  const alias = args.model || DEFAULT_IMAGE_MODEL;
  const model = IMAGE_MODELS[alias];
  if (!model) return toolError(`Unknown model ${args.model}`);
  if (args.transparent_background && alias !== "nano-banana-3") {
    return toolError("transparent_background needs model nano-banana-3");
  }

  const { job, done } = startJob(
    "image",
    {
      prompt: args.prompt,
      model: alias,
      transparent_background: !!args.transparent_background,
      aspect_ratio: args.aspect_ratio || "1:1",
      image_size: args.image_size || "1K",
      reference_images: args.reference_images,
      previous_interaction_id: args.previous_interaction_id,
    },
    runImage,
  );

  const fin = await Promise.race([done, new Promise((ok) => setTimeout(() => ok(null), IMAGE_WAIT_MS))]);
  if (!fin) {
    return text({
      job_id: job.id,
      status: "running",
      hint: "Image is taking longer than usual. Call check_image with this job_id in 30–60 seconds.",
    });
  }
  return imageResult(fin);
}

async function checkImage({ job_id }) {
  const job = await loadJob(job_id);
  if (!job || job.type !== "image") return toolError("No such image job.");
  if (job.status === "running") return text({ status: "running", hint: "Still generating — check again in 30 seconds." });
  return imageResult(job);
}

async function imageResult(job) {
  if (job.status === "errored") return toolError(job.error);
  const o = job.output;
  const content = [
    {
      type: "text",
      text: JSON.stringify({ job_id: job.id, links: o.links, interaction_id: o.interaction_id, model: o.model, notes: o.notes }),
    },
  ];
  for (const name of o.files) {
    const data = await fsp.readFile(path.join(FILES, name));
    content.push({ type: "image", data: data.toString("base64"), mimeType: EXT_MIME[name.split(".").pop()] || "image/png" });
  }
  return { content };
}

async function runImage(job) {
  const p = job.params;
  const model = IMAGE_MODELS[p.model];
  const input = [];
  for (const url of p.reference_images || []) {
    const img = await loadImage(url);
    input.push({ type: "image", mime_type: img.mime, data: img.bytes.toString("base64") });
  }
  input.push({ type: "text", text: p.prompt });

  // JPEG keeps inline results small; transparency needs PNG (Gemini rejects image/jpeg with a transparent background).
  const response_format = {
    type: "image",
    mime_type: p.transparent_background ? "image/png" : "image/jpeg",
    aspect_ratio: p.aspect_ratio,
  };
  if (p.transparent_background) response_format.background = "transparent";
  if (p.model !== "nano-banana-lite") response_format.image_size = p.image_size;

  const body = { model, input, response_format };
  if (p.previous_interaction_id) body.previous_interaction_id = p.previous_interaction_id;

  let res = await gemini("/interactions", body, 10 * 60_000);
  if (!res.ok && res.status === 400 && /mime/i.test(res.text)) {
    delete response_format.mime_type;
    res = await gemini("/interactions", body, 10 * 60_000);
  }
  if (!res.ok) throw new Error(`Gemini error ${res.status}: ${res.text.slice(0, 1500)}`);

  const { media: images, texts } = collectOutputs(res.json, "image");
  if (!images.length) {
    throw new Error(
      "Gemini returned no image." + (texts.length ? ` Model said: ${texts.join(" ")}` : "") +
        ` (status: ${res.json?.status || "unknown"})`,
    );
  }
  const files = [];
  for (const img of images) {
    const mime = img.mime_type || "image/png";
    const name = `${crypto.randomUUID()}.${MIME_EXT[mime] || "png"}`;
    await fsp.writeFile(path.join(FILES, name), Buffer.from(img.data, "base64"));
    files.push(name);
  }
  return {
    files,
    links: files.map((n) => `${PUBLIC_URL}/files/${n}`),
    interaction_id: res.json.id,
    model,
    notes: texts.join(" ") || undefined,
  };
}

// ---------------------------------------------------------------- video

async function startVideo(args) {
  if (args.image_url && !/^https?:\/\//.test(args.image_url)) return toolError("image_url must be http(s)");
  const { job } = startJob(
    "video",
    {
      prompt: args.prompt,
      aspect_ratio: args.aspect_ratio || "16:9",
      resolution: args.resolution || "720p",
      image_url: args.image_url,
      previous_interaction_id: args.previous_interaction_id,
    },
    runVideo,
  );
  return text({ job_id: job.id, status: "started", hint: "Call check_video with this job_id in about a minute." });
}

async function checkVideo({ job_id }) {
  const job = await loadJob(job_id);
  if (!job || job.type !== "video") return toolError("No such video job.");
  if (job.status === "complete") return text({ status: "done", ...job.output });
  if (job.status === "errored") return toolError(`Video job failed: ${job.error}`);
  return text({ status: job.status, stage: job.stage, hint: "Still generating — check again in 30–60 seconds." });
}

async function runVideo(job, setStage) {
  const p = job.params;
  const input = [];
  if (p.image_url) {
    const img = await loadImage(p.image_url);
    input.push({ type: "image", mime_type: img.mime, data: img.bytes.toString("base64") });
  }
  input.push({ type: "text", text: p.prompt });

  const body = {
    model: VIDEO_MODEL,
    input,
    response_format: { type: "video", aspect_ratio: p.aspect_ratio, resolution: p.resolution, delivery: "uri" },
  };
  if (p.previous_interaction_id) body.previous_interaction_id = p.previous_interaction_id;

  await setStage("generating");
  const res = await gemini("/interactions", body, 30 * 60_000);
  if (!res.ok) throw new Error(`Gemini error ${res.status}: ${res.text.slice(0, 800)}`);

  const { media: videos, texts } = collectOutputs(res.json, "video");
  if (!videos.length) throw new Error("Gemini returned no video." + (texts.length ? ` Model said: ${texts.join(" ")}` : ""));
  const v = videos[0];
  const name = `${crypto.randomUUID()}.mp4`;
  const dest = path.join(FILES, name);

  if (v.data) {
    await fsp.writeFile(dest, Buffer.from(v.data, "base64"));
  } else {
    const fileId = /files\/([^/:?]+)/.exec(v.uri)?.[1];
    if (!fileId) throw new Error(`Unexpected file URI: ${v.uri}`);

    await setStage("processing");
    for (let i = 0; ; i++) {
      const r = await fetch(`${GEMINI}/files/${fileId}`, { headers: { "x-goog-api-key": GEMINI_API_KEY } });
      if (!r.ok) throw new Error(`files.get ${r.status}: ${(await r.text()).slice(0, 300)}`);
      const st = (await r.json()).state;
      const s = typeof st === "string" ? st : st?.name;
      if (s === "ACTIVE") break;
      if (s === "FAILED") throw new Error("Gemini file processing failed");
      if (i >= 120) throw new Error("Timed out waiting for the video file");
      await new Promise((ok) => setTimeout(ok, 5000));
    }

    await setStage("downloading");
    const r = await fetch(`${GEMINI}/files/${fileId}:download?alt=media`, { headers: { "x-goog-api-key": GEMINI_API_KEY } });
    if (!r.ok) throw new Error(`download ${r.status}: ${(await r.text()).slice(0, 300)}`);
    await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(dest + ".part"));
    await fsp.rename(dest + ".part", dest);
  }
  return { link: `${PUBLIC_URL}/files/${name}`, links: [`${PUBLIC_URL}/files/${name}`], interaction_id: res.json.id, notes: texts.join(" ") || undefined };
}

// ---------------------------------------------------------------- text (ask_gemini)

async function askGemini(args) {
  const alias = args.model || "flash";
  if (!TEXT_MODELS[alias]) return toolError(`Unknown model ${args.model}`);
  if (!String(args.question || "").trim()) return toolError("question is required");
  for (const u of args.image_urls || []) if (!/^https?:\/\//.test(u)) return toolError("image_urls must be http(s)");

  const { job, done } = startJob(
    "answer",
    {
      prompt: args.question,
      context: args.context,
      model: alias,
      google_search: !!args.google_search,
      image_urls: args.image_urls,
      previous_interaction_id: args.previous_interaction_id,
    },
    runAnswer,
  );

  const fin = await Promise.race([done, new Promise((ok) => setTimeout(() => ok(null), IMAGE_WAIT_MS))]);
  if (!fin) {
    return text({
      job_id: job.id,
      status: "running",
      hint: "Gemini is still thinking. Call check_answer with this job_id in 30–60 seconds.",
    });
  }
  return answerResult(fin);
}

async function checkAnswer({ job_id }) {
  const job = await loadJob(job_id);
  if (!job || job.type !== "answer") return toolError("No such answer job.");
  if (job.status === "running") return text({ status: "running", hint: "Still thinking — check again in 30 seconds." });
  return answerResult(job);
}

function answerResult(job) {
  if (job.status === "errored") return toolError(job.error);
  const o = job.output;
  let answer = o.answer;
  if (o.sources?.length) answer += "\n\nSources:\n" + o.sources.map((s) => `- ${s.title || s.url}: ${s.url}`).join("\n");
  return {
    content: [
      { type: "text", text: answer },
      { type: "text", text: JSON.stringify({ job_id: job.id, interaction_id: o.interaction_id, model: o.model }) },
    ],
  };
}

async function runAnswer(job) {
  const p = job.params;
  const model = TEXT_MODELS[p.model];
  const input = [];
  for (const url of p.image_urls || []) {
    const img = await loadImage(url);
    input.push({ type: "image", mime_type: img.mime, data: img.bytes.toString("base64") });
  }
  if (p.context) input.push({ type: "text", text: `Context to consider:\n\n${p.context}` });
  input.push({ type: "text", text: p.prompt });

  const body = { model, input, system_instruction: ASK_SYSTEM };
  if (p.google_search) body.tools = [{ type: "google_search" }];
  if (p.previous_interaction_id) body.previous_interaction_id = p.previous_interaction_id;

  const res = await gemini("/interactions", body, 10 * 60_000);
  if (!res.ok) throw new Error(`Gemini error ${res.status}: ${res.text.slice(0, 1500)}`);

  const { texts, sources } = collectText(res.json);
  if (!texts.length) throw new Error(`Gemini returned no text (status: ${res.json?.status || "unknown"})`);
  return { answer: texts.join("\n\n"), sources, interaction_id: res.json.id, model };
}

// Final answer text plus url_citation annotations (Google Search grounding) from model_output steps.
function collectText(json) {
  const texts = [];
  const seen = new Map();
  const visit = (b) => {
    if (b?.type !== "text" || !b.text) return;
    texts.push(b.text);
    for (const a of b.annotations || []) {
      if (a?.type === "url_citation" && a.url && !seen.has(a.url)) seen.set(a.url, { title: a.title, url: a.url });
    }
  };
  for (const s of json?.steps || []) {
    if (s.type && s.type !== "model_output") continue;
    for (const c of s.content || []) visit(c);
  }
  for (const c of json?.outputs || []) visit(c);
  return { texts, sources: [...seen.values()] };
}

// ---------------------------------------------------------------- Gemini helpers

async function gemini(p, body, timeoutMs = 5 * 60_000) {
  const r = await fetch(GEMINI + p, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const t = await r.text();
  let json = null;
  try {
    json = JSON.parse(t);
  } catch {}
  return { ok: r.ok, status: r.status, text: t, json };
}

function collectOutputs(json, kind) {
  const media = [];
  const texts = [];
  const visit = (b) => {
    if (!b || typeof b !== "object") return;
    if (b.type === kind && (b.data || b.uri)) media.push(b);
    else if (b.type === "text" && b.text) texts.push(b.text);
  };
  for (const s of json?.steps || []) {
    if (s.type && s.type !== "model_output") continue;
    for (const c of s.content || []) visit(c);
  }
  for (const c of json?.outputs || []) visit(c);
  if (json?.[`output_${kind}`]) visit({ type: kind, ...json[`output_${kind}`] });
  return { media, texts };
}

async function loadImage(url) {
  const local = url.startsWith(`${PUBLIC_URL}/files/`) ? safeName(url.slice(PUBLIC_URL.length + 7)) : null;
  if (local) {
    const ext = local.split(".").pop();
    return { bytes: await fsp.readFile(path.join(FILES, local)), mime: EXT_MIME[ext] || "image/png" };
  }
  const r = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`Could not fetch ${url}: ${r.status}`);
  const mime = (r.headers.get("content-type") || "image/jpeg").split(";")[0];
  if (!mime.startsWith("image/")) throw new Error(`${url} is not an image (${mime})`);
  return { bytes: Buffer.from(await r.arrayBuffer()), mime };
}

const safeName = (n) => (/^[0-9a-f-]{36}\.[a-z0-9]{2,4}$/.test(n) ? n : null);
const text = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });
const toolError = (msg) => ({ content: [{ type: "text", text: msg }], isError: true });
const rpcError = (code, message) => Object.assign(new Error(message), { rpc: { code, message } });

// ---------------------------------------------------------------- OAuth store

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const rand = (n = 32) => crypto.randomBytes(n).toString("base64url");
let db = { clients: {}, access: {}, refresh: {} };
const codes = new Map(); // short-lived, memory only
const failures = []; // timestamps of failed logins

async function loadDb() {
  try {
    db = { clients: {}, access: {}, refresh: {}, ...JSON.parse(await fsp.readFile(OAUTH_DB, "utf8")) };
  } catch {}
}
let saving = Promise.resolve();
function saveDb() {
  const now = Date.now();
  for (const t of ["access", "refresh"]) for (const [k, v] of Object.entries(db[t])) if (v.exp < now) delete db[t][k];
  const snapshot = JSON.stringify(db);
  saving = saving.then(async () => {
    await fsp.writeFile(OAUTH_DB + ".tmp", snapshot, { mode: 0o600 });
    await fsp.rename(OAUTH_DB + ".tmp", OAUTH_DB);
  });
  return saving;
}

function redirectAllowed(uri) {
  if (ALLOWED_REDIRECTS.includes(uri)) return true;
  try {
    const u = new URL(uri); // loopback redirects (Claude Desktop / Claude Code)
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}

function issueTokens(client_id, scope) {
  const access = rand();
  const refresh = rand();
  const now = Date.now();
  db.access[sha(access)] = { client_id, scope, exp: now + ACCESS_TTL };
  db.refresh[sha(refresh)] = { client_id, scope, exp: now + REFRESH_TTL };
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope };
}

function bearerOk(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  if (!m) return false;
  const t = db.access[sha(m[1].trim())];
  return !!t && t.exp > Date.now() && !!db.clients[t.client_id];
}

function clientAuth(req, form) {
  let id = form.get("client_id");
  let secret = form.get("client_secret");
  const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization || "");
  if (basic) {
    const [u, p] = Buffer.from(basic[1], "base64").toString().split(":");
    id = decodeURIComponent(u || "");
    secret = decodeURIComponent(p || "");
  }
  const c = id && db.clients[id];
  if (!c) return null;
  if (c.secret_hash) {
    if (!secret || sha(secret) !== c.secret_hash) return null;
  }
  return { id, ...c };
}

const asMeta = () => ({
  issuer: PUBLIC_URL,
  authorization_endpoint: `${PUBLIC_URL}/authorize`,
  token_endpoint: `${PUBLIC_URL}/token`,
  registration_endpoint: `${PUBLIC_URL}/register`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
  scopes_supported: ["mcp"],
});
const prMeta = () => ({
  resource: MCP_URL,
  authorization_servers: [PUBLIC_URL],
  bearer_methods_supported: ["header"],
  scopes_supported: ["mcp"],
  resource_name: "Gemini media (images & video)",
});

// ---------------------------------------------------------------- OAuth endpoints

async function handleRegister(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req, 64 * 1024));
  } catch {
    return send(res, 400, { error: "invalid_client_metadata", error_description: "JSON body required" }, CORS);
  }
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  if (!uris.length || !uris.every(redirectAllowed)) {
    return send(res, 400, { error: "invalid_redirect_uri", error_description: "redirect_uri not allowed" }, CORS);
  }
  const method = ["client_secret_post", "client_secret_basic"].includes(body.token_endpoint_auth_method)
    ? body.token_endpoint_auth_method
    : "none";
  const client_id = rand(16);
  const secret = method === "none" ? null : rand();
  const ids = Object.keys(db.clients); // keep the store small
  if (ids.length >= 50) delete db.clients[ids.sort((a, b) => db.clients[a].created - db.clients[b].created)[0]];
  db.clients[client_id] = {
    name: String(body.client_name || "client").slice(0, 100),
    redirect_uris: uris,
    method,
    secret_hash: secret ? sha(secret) : null,
    created: Date.now(),
  };
  await saveDb();
  console.log(`registered OAuth client ${client_id} (${db.clients[client_id].name})`);
  send(
    res,
    201,
    {
      client_id,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: db.clients[client_id].name,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
    },
    CORS,
  );
}

function validateAuthorize(q) {
  const c = db.clients[q.get("client_id")];
  if (!c) return "Unknown client. Remove the connector in Claude and add it again.";
  if (!c.redirect_uris.includes(q.get("redirect_uri"))) return "redirect_uri does not match the registered client.";
  if (q.get("response_type") !== "code") return "response_type must be code.";
  if (!q.get("code_challenge") || q.get("code_challenge_method") !== "S256") return "PKCE (S256) is required.";
  return null;
}

function redirectWith(res, uri, params) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  res.writeHead(302, { location: u.toString(), "cache-control": "no-store" });
  res.end();
}

async function handleAuthorize(req, res, url) {
  const isPost = req.method === "POST";
  const q = isPost ? new URLSearchParams(await readBody(req, 16 * 1024)) : url.searchParams;
  const err = validateAuthorize(q);
  if (err) return send(res, 400, page("Can't connect", `<p>${esc(err)}</p>`), { "content-type": "text/html; charset=utf-8" });

  const client = db.clients[q.get("client_id")];
  if (!isPost) return send(res, 200, loginPage(q, client), HTML);

  if (q.get("action") === "deny") {
    return redirectWith(res, q.get("redirect_uri"), { error: "access_denied", state: q.get("state"), iss: PUBLIC_URL });
  }

  const now = Date.now();
  while (failures.length && failures[0] < now - 15 * 60_000) failures.shift();
  if (failures.length >= 10) return send(res, 429, page("Too many attempts", "<p>Try again in 15 minutes.</p>"), HTML);

  if (!verifyPassword(q.get("password") || "", ADMIN_PASSWORD_HASH)) {
    failures.push(now);
    console.warn(`failed login from ${req.headers["cf-connecting-ip"] || req.socket.remoteAddress}`);
    return send(res, 401, loginPage(q, client, "Wrong password."), HTML);
  }

  const code = rand();
  codes.set(sha(code), {
    client_id: q.get("client_id"),
    redirect_uri: q.get("redirect_uri"),
    challenge: q.get("code_challenge"),
    scope: q.get("scope") || "mcp",
    exp: now + 5 * 60_000,
  });
  console.log(`authorized client ${q.get("client_id")}`);
  redirectWith(res, q.get("redirect_uri"), { code, state: q.get("state"), iss: PUBLIC_URL });
}

async function handleToken(req, res) {
  const raw = await readBody(req, 64 * 1024);
  const form = (req.headers["content-type"] || "").includes("application/json")
    ? new URLSearchParams(Object.entries(JSON.parse(raw || "{}")))
    : new URLSearchParams(raw);
  const fail = (status, error, desc) => send(res, status, { error, error_description: desc }, { ...CORS, "cache-control": "no-store" });

  const client = clientAuth(req, form);
  if (!client) return fail(401, "invalid_client", "Unknown client or bad credentials");

  const grant = form.get("grant_type");
  if (grant === "authorization_code") {
    const key = sha(form.get("code") || "");
    const c = codes.get(key);
    codes.delete(key); // single use
    if (!c || c.exp < Date.now() || c.client_id !== client.id) return fail(400, "invalid_grant", "Invalid or expired code");
    if (form.get("redirect_uri") && form.get("redirect_uri") !== c.redirect_uri) return fail(400, "invalid_grant", "redirect_uri mismatch");
    const verifier = form.get("code_verifier") || "";
    if (crypto.createHash("sha256").update(verifier).digest("base64url") !== c.challenge) {
      return fail(400, "invalid_grant", "PKCE verification failed");
    }
    const tokens = issueTokens(client.id, c.scope);
    await saveDb();
    return send(res, 200, tokens, { ...CORS, "cache-control": "no-store" });
  }

  if (grant === "refresh_token") {
    const key = sha(form.get("refresh_token") || "");
    const r = db.refresh[key];
    if (!r || r.exp < Date.now() || r.client_id !== client.id) return fail(400, "invalid_grant", "Invalid refresh token");
    delete db.refresh[key]; // rotation
    const tokens = issueTokens(client.id, r.scope);
    await saveDb();
    return send(res, 200, tokens, { ...CORS, "cache-control": "no-store" });
  }

  return fail(400, "unsupported_grant_type", "Use authorization_code or refresh_token");
}

// ---------------------------------------------------------------- HTML

const HTML = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY" };
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function page(title, inner) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
body{font:16px/1.5 system-ui,sans-serif;background:#f4f4f5;color:#18181b;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;padding:32px;border-radius:14px;box-shadow:0 2px 20px #0001;width:min(380px,90vw)}
h1{font-size:20px;margin:0 0 8px}p{color:#52525b;margin:0 0 16px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #d4d4d8;border-radius:8px;font-size:16px;margin-bottom:12px}
.row{display:flex;gap:8px}button{flex:1;padding:10px;border-radius:8px;border:0;font-size:15px;cursor:pointer}
.ok{background:#2563eb;color:#fff}.no{background:#e4e4e7}.err{color:#dc2626}
</style></head><body><main>${inner}</main></body></html>`;
}

function loginPage(q, client, error) {
  const hidden = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope", "resource"]
    .map((k) => (q.get(k) != null ? `<input type="hidden" name="${k}" value="${esc(q.get(k))}">` : ""))
    .join("");
  const host = (() => {
    try {
      return new URL(q.get("redirect_uri")).host;
    } catch {
      return "?";
    }
  })();
  return page(
    "Connect to Gemini media",
    `<h1>Allow access?</h1>
<p><b>${esc(client.name)}</b> (${esc(host)}) wants to generate images and videos with your Gemini key.</p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="/authorize">${hidden}
<input type="password" name="password" placeholder="Admin password" autocomplete="current-password" autofocus>
<div class="row"><button class="no" name="action" value="deny">Deny</button><button class="ok" name="action" value="allow">Allow</button></div>
</form>`,
  );
}


// ---------------------------------------------------------------- skills (Skills over MCP extension)
// Each skills/<name>/ folder with a SKILL.md is served as a skill: skills/list and skills/get return the
// frontmatter and a manifest (URI, SHA-256, size) of every file; the files are read with resources/read.

let SKILLS = []; // [{ entry, files: Map<uri, { file, bytes }> }]

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) return null;
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    out[kv[1]] = v;
  }
  return out;
}

async function walk(dir, rel = "") {
  const out = [];
  for (const d of await fsp.readdir(path.join(dir, rel), { withFileTypes: true })) {
    if (d.name.startsWith(".")) continue;
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...(await walk(dir, r)));
    else if (d.isFile()) out.push(r);
  }
  return out.sort();
}

async function loadSkills() {
  const list = [];
  const dirs = await fsp.readdir(SKILLS_DIR, { withFileTypes: true }).catch(() => []);
  for (const d of dirs.filter((x) => x.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const root = path.join(SKILLS_DIR, d.name);
    try {
      const md = await fsp.readFile(path.join(root, "SKILL.md"), "utf8");
      const fm = parseFrontmatter(md);
      if (!fm?.name || !fm?.description || fm.name !== d.name) {
        console.error(`skills: skipping ${d.name} (SKILL.md needs name = folder name, and a description)`);
        continue;
      }
      const files = new Map();
      const resources = [];
      for (const rel of await walk(root)) {
        const bytes = await fsp.readFile(path.join(root, rel));
        const uri = `skill://${d.name}/${rel}`;
        files.set(uri, { file: rel, bytes });
        resources.push({ uri, digest: `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`, size: bytes.length });
      }
      if (resources.length > 512) throw new Error("more than 512 files");
      list.push({ entry: { uri: `skill://${d.name}/SKILL.md`, frontmatter: fm, resources }, files });
    } catch (e) {
      console.error(`skills: skipping ${d.name}: ${e.message}`);
    }
  }
  SKILLS = list;
  if (list.length) console.log(`skills: serving ${list.map((s) => s.entry.frontmatter.name).join(", ")}`);
}

const TEXT_EXT = { md: "text/markdown", txt: "text/plain", json: "application/json", yaml: "text/yaml", yml: "text/yaml",
  csv: "text/csv", html: "text/html", js: "text/javascript", mjs: "text/javascript", py: "text/x-python", sh: "text/x-shellscript" };
const BIN_EXT = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", svg: "image/svg+xml", pdf: "application/pdf" };

function readSkillFile(uri) {
  for (const s of SKILLS) {
    const f = s.files.get(uri);
    if (!f) continue;
    const ext = f.file.split(".").pop().toLowerCase();
    if (BIN_EXT[ext] && ext !== "svg") return { uri, mimeType: BIN_EXT[ext], blob: f.bytes.toString("base64") };
    return { uri, mimeType: TEXT_EXT[ext] || BIN_EXT[ext] || "text/plain", text: f.bytes.toString("utf8") };
  }
  return null;
}

// ---------------------------------------------------------------- MCP / HTTP

async function handleRpc(msg) {
  const { id, method, params } = msg || {};
  if (id === undefined || id === null) return null;
  try {
    let result;
    switch (method) {
      case "initialize": {
        const asked = params?.protocolVersion;
        result = {
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: INSTRUCTIONS,
        };
        break;
      }
      case "ping":
        result = {};
        break;
      case "tools/list":
        result = { tools: TOOLS };
        break;
      case "tools/call":
        try {
          result = await callTool(params?.name, params?.arguments || {});
        } catch (e) {
          if (e.rpc) throw e;
          result = toolError(`Error: ${e.message}`);
        }
        break;
      default:
        throw rpcError(-32601, `Method not found: ${method}`);
    }
    return { jsonrpc: "2.0", id, result };
  } catch (e) {
    return { jsonrpc: "2.0", id, error: e.rpc || { code: -32603, message: e.message } };
  }
}


// Revision 2026-07-28 ("modern"): stateless, every request carries its version and capabilities in _meta,
// mirrored in HTTP headers. Returns { status, body } (body null for notifications).
const CACHE = { ttlMs: 300_000, cacheScope: "public" };
const decodeHeader = (v) => {
  const m = /^=\?base64\?(.*)\?=$/.exec(v || "");
  return m ? Buffer.from(m[1], "base64").toString("utf8") : v;
};

async function handleModern(msg, req) {
  const { id, method, params } = msg || {};
  const meta = params?._meta || {};
  const fail = (status, code, message, data) => ({
    status,
    body: { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } },
  });
  if (id === undefined || id === null) return { status: 202, body: null }; // notifications: nothing to do

  const version = meta[K.version];
  if (!MODERN.includes(version)) {
    return fail(400, -32022, "Unsupported protocol version", { supported: [...MODERN, ...PROTOCOLS], requested: version });
  }
  if (!meta[K.caps] || typeof meta[K.caps] !== "object") {
    return fail(400, -32602, `Missing ${K.caps} in params._meta`);
  }
  const h = req.headers;
  if (h["mcp-protocol-version"] !== version) return fail(400, -32020, "Header mismatch: MCP-Protocol-Version");
  if (h["mcp-method"] !== method) return fail(400, -32020, "Header mismatch: Mcp-Method");
  const nameSource = { "tools/call": params?.name, "resources/read": params?.uri, "prompts/get": params?.name }[method];
  if (nameSource !== undefined && decodeHeader(h["mcp-name"]) !== nameSource) {
    return fail(400, -32020, "Header mismatch: Mcp-Name");
  }

  const ok = (result) => ({
    status: 200,
    body: { jsonrpc: "2.0", id, result: { resultType: "complete", ...result, _meta: { [K.serverInfo]: SERVER_INFO } } },
  });
  const skillByUri = (uri) => SKILLS.find((s) => s.entry.uri === uri);
  try {
    switch (method) {
      case "server/discover":
        return ok({
          supportedVersions: [...MODERN, ...PROTOCOLS],
          capabilities: { tools: {}, resources: {}, extensions: { [SKILLS_EXT]: {} } },
          instructions: INSTRUCTIONS,
          ...CACHE,
        });
      case "tools/list":
        return ok({ tools: TOOLS, ...CACHE });
      case "tools/call":
        try {
          return ok(await callTool(params?.name, params?.arguments || {}));
        } catch (e) {
          if (e.rpc) return fail(400, e.rpc.code, e.rpc.message);
          return ok(toolError(`Error: ${e.message}`));
        }
      case "resources/list":
        return ok({ resources: [], ...CACHE });
      case "resources/templates/list":
        return ok({ resourceTemplates: [], ...CACHE });
      case "resources/read": {
        const c = readSkillFile(params?.uri);
        if (!c) return fail(400, -32602, `Unknown resource: ${params?.uri}`);
        return ok({ contents: [c], ...CACHE });
      }
      case "skills/list":
        return ok({ skills: SKILLS.map((s) => s.entry), ...CACHE });
      case "skills/get": {
        const s = skillByUri(params?.uri);
        if (!s) return fail(400, -32602, `Unknown skill: ${params?.uri}`);
        return ok({ skill: s.entry, ...CACHE });
      }
      default:
        return fail(404, -32601, `Method not found: ${method}`);
    }
  } catch (e) {
    console.error(e);
    return fail(500, -32603, "Internal error");
  }
}

function send(res, status, body, headers = {}) {
  const isJson = body !== undefined && typeof body !== "string";
  res.writeHead(status, { ...(isJson ? { "content-type": "application/json" } : {}), ...headers });
  res.end(isJson ? JSON.stringify(body) : body);
}

async function readBody(req, limit = 25 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new Error("too large");
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function serveFile(req, res, url) {
  const name = safeName(url.pathname.slice(7));
  const file = name && path.join(FILES, name);
  const st = file && (await fsp.stat(file).catch(() => null));
  if (!st) return send(res, 404, "Not found");
  const mime = EXT_MIME[name.split(".").pop()] || "application/octet-stream";
  const headers = { "content-type": mime, "accept-ranges": "bytes", "cache-control": "public, max-age=31536000, immutable" };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : st.size - 1;
    if (start < 0) start = 0;
    if (start >= st.size || end < start) return send(res, 416, "", { "content-range": `bytes */${st.size}` });
    end = Math.min(end, st.size - 1);
    res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${st.size}`, "content-length": end - start + 1 });
    if (req.method === "HEAD") return res.end();
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, "content-length": st.size });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    const p = url.pathname.replace(/\/+$/, "") || "/";

    if (req.method === "OPTIONS") return send(res, 204, "", { ...CORS, "access-control-max-age": "86400" });
    if (p === "/healthz") return send(res, 200, "ok");
    if (p.startsWith("/files/") && (req.method === "GET" || req.method === "HEAD")) return serveFile(req, res, url);

    // discovery (with and without the /mcp suffix, as clients differ)
    if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp") {
      return send(res, 200, prMeta(), CORS);
    }
    if (
      p === "/.well-known/oauth-authorization-server" ||
      p === "/.well-known/oauth-authorization-server/mcp" ||
      p === "/.well-known/openid-configuration" ||
      p === "/mcp/.well-known/oauth-authorization-server"
    ) {
      return send(res, 200, asMeta(), CORS);
    }
    if (p === "/register" && req.method === "POST") return handleRegister(req, res);
    if (p === "/authorize" && (req.method === "GET" || req.method === "POST")) return handleAuthorize(req, res, url);
    if (p === "/token" && req.method === "POST") return handleToken(req, res);

    if (p === "/mcp") {
      if (!bearerOk(req)) {
        return send(res, 401, { error: "invalid_token" }, {
          ...CORS,
          "www-authenticate": `Bearer resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource", scope="mcp"`,
        });
      }
      if (req.method === "GET") return send(res, 405, "Method Not Allowed", { allow: "POST" });
      if (req.method === "DELETE") return send(res, 204, "");
      if (req.method !== "POST") return send(res, 405, "Method Not Allowed");

      let payload;
      try {
        payload = JSON.parse(await readBody(req));
      } catch {
        return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      }
      // Modern (2026-07-28) requests carry the protocol version in _meta and the MCP-Protocol-Version header.
      const hv = req.headers["mcp-protocol-version"];
      if (!Array.isArray(payload) && payload?.method !== "initialize" && (payload?.params?._meta?.[K.version] || hv >= "2026-07-28")) {
        const { status, body } = await handleModern(payload, req);
        return body ? send(res, status, body) : send(res, status, "");
      }
      const batch = Array.isArray(payload);
      const replies = (await Promise.all((batch ? payload : [payload]).map(handleRpc))).filter(Boolean);
      if (!replies.length) return send(res, 202, "");
      return send(res, 200, batch ? replies : replies[0]);
    }

    send(res, 404, "Not found");
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, "Internal error");
  }
});

// ---------------------------------------------------------------- startup

await fsp.mkdir(FILES, { recursive: true });
await fsp.mkdir(JOBS, { recursive: true });
await loadDb();
await loadSkills();
for (const f of await fsp.readdir(JOBS)) {
  if (!f.endsWith(".json")) continue;
  try {
    const job = JSON.parse(await fsp.readFile(path.join(JOBS, f), "utf8"));
    if (!job.type) job.type = "video"; // jobs from v1
    if (job.status === "running") {
      job.status = "errored";
      job.error = "Server restarted during generation — please start it again.";
    }
    await saveJob(job);
  } catch {}
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of codes) if (v.exp < now) codes.delete(k);
}, 60_000).unref();

// Optional retention: delete generated files and finished job records older than FILE_RETENTION_DAYS.
async function cleanupOldFiles() {
  if (!(FILE_RETENTION_DAYS > 0)) return;
  const cutoff = Date.now() - FILE_RETENTION_DAYS * 86_400_000;
  let files = 0;
  let jobs = 0;
  for (const name of await fsp.readdir(FILES)) {
    const p = path.join(FILES, name);
    try {
      const st = await fsp.stat(p);
      if (st.isFile() && st.mtimeMs < cutoff) {
        await fsp.unlink(p);
        files++;
      }
    } catch {}
  }
  for (const name of await fsp.readdir(JOBS)) {
    if (!name.endsWith(".json")) continue;
    const p = path.join(JOBS, name);
    try {
      const job = JSON.parse(await fsp.readFile(p, "utf8"));
      const when = Date.parse(job.finished || job.created || "");
      if (job.status !== "running" && when < cutoff) {
        await fsp.unlink(p);
        jobs++;
      }
    } catch {}
  }
  if (files || jobs) console.log(`cleanup: removed ${files} file(s) and ${jobs} job record(s) older than ${FILE_RETENTION_DAYS} days`);
}
if (FILE_RETENTION_DAYS > 0) {
  cleanupOldFiles().catch((e) => console.error("cleanup failed:", e));
  setInterval(() => cleanupOldFiles().catch((e) => console.error("cleanup failed:", e)), 6 * 3_600_000).unref();
}

server.requestTimeout = 10 * 60_000;
server.listen(PORT, () => console.log(`gemini-mcp v2 on :${PORT} — ${MCP_URL}`));
