/**
 * Anthropic Messages API compatible shim HTTP server for Memory Bank.
 *
 * [Assumptions / 가정]
 * 1. Memory Bank's callHaiku (src/llm.ts) sends HTTP POST requests to /v1/messages in Anthropic Messages API format.
 * 2. MEMORY_BANK_API_BASE_URL is set to point to this shim server (e.g., http://127.0.0.1:8787).
 * 3. The incoming JSON payload contains { model, max_tokens, system, messages }.
 * 4. The Anthropic Messages API expected response is { content: [{ type: "text", text: "..." }], stop_reason: "end_turn", role: "assistant", model: "..." }.
 * 5. Prompt text concatenated from system and messages is piped into external CLI via stdin.
 * 6. The shim server strictly binds to local loopback (127.0.0.1) for security.
 * 7. Node.js built-in modules only (node:http, node:child_process, node:url, node:path, node:process).
 */

import http from 'node:http';
import { spawn } from 'node:child_process';
import { URL, fileURLToPath } from 'node:url';
import path from 'node:path';
import process from 'node:process';

function parseArgs(argsStr) {
  if (!argsStr || typeof argsStr !== 'string') return [];
  const args = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < argsStr.length; i++) {
    const char = argsStr[i];
    if (char === "'" && !inDouble) {
      inSingle = !inSingle;
      current += char;
    } else if (char === '"' && !inSingle) {
      inDouble = !inDouble;
      current += char;
    } else if (/\s/.test(char) && !inSingle && !inDouble) {
      if (current.length > 0) {
        args.push(current);
        current = '';
      }
    } else {
      current += char;
    }
  }
  if (current.length > 0) {
    args.push(current);
  }

  return args.map(arg => {
    if (
      (arg.startsWith('"') && arg.endsWith('"')) ||
      (arg.startsWith("'") && arg.endsWith("'"))
    ) {
      return arg.slice(1, -1);
    }
    return arg;
  });
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(item => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          if (item.type === 'text' && typeof item.text === 'string') {
            return item.text;
          }
          if (typeof item.text === 'string') {
            return item.text;
          }
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text;
  }
  return '';
}

function buildPrompt(body) {
  const parts = [];
  if (body.system) {
    const sysText = extractText(body.system);
    if (sysText) {
      parts.push(`System:\n${sysText}`);
    }
  }
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      const role = msg.role || 'user';
      const text = extractText(msg.content);
      parts.push(`${role}:\n${text}`);
    }
  }
  return parts.join('\n\n');
}

export function createServer(opts = {}) {
  const defaultCmd = 'codex';
  const defaultArgs = 'exec --color never --skip-git-repo-check -m gpt-5.6-luna -c model_reasoning_effort="medium" -';

  const cmd = opts.cmd || process.env.MB_SHIM_CMD || defaultCmd;
  const rawArgs = opts.args !== undefined ? opts.args : (process.env.MB_SHIM_ARGS !== undefined ? process.env.MB_SHIM_ARGS : defaultArgs);
  const args = Array.isArray(rawArgs) ? rawArgs : parseArgs(rawArgs);
  const timeoutMs = Number(opts.timeoutMs || process.env.MB_SHIM_TIMEOUT_MS || 300000);

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    if (req.method !== 'POST' || reqUrl.pathname !== '/v1/messages') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not Found', status: 404 } }));
      return;
    }

    const startTime = Date.now();
    let bodyData = '';

    req.on('data', chunk => {
      bodyData += chunk;
    });

    req.on('end', () => {
      let body;
      try {
        body = JSON.parse(bodyData || '{}');
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid JSON request body', status: 400 } }));
        return;
      }

      const promptStr = buildPrompt(body);
      const promptLen = Buffer.byteLength(promptStr, 'utf8');
      const model = body.model || 'unknown';

      let child;
      try {
        child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        const duration = Date.now() - startTime;
        console.log(`[${new Date().toISOString()}] POST /v1/messages prompt_len=${promptLen} resp_len=0 duration_ms=${duration} exit_code=1 error=${err.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Failed to spawn process: ${err.message}` } }));
        return;
      }

      let stdoutData = '';
      let stderrData = '';
      let isSettled = false;

      const timer = setTimeout(() => {
        if (isSettled) return;
        isSettled = true;
        child.kill('SIGTERM');
        const duration = Date.now() - startTime;
        console.log(`[${new Date().toISOString()}] POST /v1/messages prompt_len=${promptLen} resp_len=0 duration_ms=${duration} exit_code=TIMEOUT`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `CLI execution timed out after ${timeoutMs}ms` } }));
      }, timeoutMs);

      child.stdout.on('data', chunk => {
        stdoutData += chunk;
      });

      child.stderr.on('data', chunk => {
        stderrData += chunk;
      });

      child.on('error', err => {
        if (isSettled) return;
        isSettled = true;
        clearTimeout(timer);
        const duration = Date.now() - startTime;
        console.log(`[${new Date().toISOString()}] POST /v1/messages prompt_len=${promptLen} resp_len=0 duration_ms=${duration} exit_code=ERR error=${err.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `Child process error: ${err.message}` } }));
      });

      child.on('close', code => {
        if (isSettled) return;
        isSettled = true;
        clearTimeout(timer);
        const duration = Date.now() - startTime;
        const respLen = Buffer.byteLength(stdoutData, 'utf8');

        console.log(`[${new Date().toISOString()}] POST /v1/messages prompt_len=${promptLen} resp_len=${respLen} duration_ms=${duration} exit_code=${code}`);

        if (code !== 0) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: `CLI exited with non-zero exit code: ${code}`, stderr: stderrData } }));
          return;
        }

        const responseObj = {
          content: [
            {
              type: 'text',
              text: stdoutData
            }
          ],
          stop_reason: 'end_turn',
          role: 'assistant',
          model: model
        };

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(responseObj));
      });

      child.stdin.write(promptStr);
      child.stdin.end();
    });
  });

  return server;
}

function getCliPort() {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && i + 1 < args.length) {
      return parseInt(args[i + 1], 10);
    }
    if (args[i].startsWith('--port=')) {
      return parseInt(args[i].slice(7), 10);
    }
  }
  if (process.env.MB_SHIM_PORT) {
    return parseInt(process.env.MB_SHIM_PORT, 10);
  }
  return 8787;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const port = getCliPort();
  const server = createServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`[MB-LLM-SHIM] Listening on http://127.0.0.1:${port}`);
  });
}
