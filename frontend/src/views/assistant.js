import { api } from '../api.js';
import { escapeHtml, showToast, triggerDownload } from '../utils.js';

const QUICK_PROMPTS = [
  'Active faults and recommended actions',
  'Battery optimization and peak shaving savings',
  'Forecast model accuracy vs baselines',
  'Solar vs wind performance ratio',
  'CO2 avoided and efficiency summary',
];

export async function renderAssistant(root) {
  const hist = await api.assistantHistory();
  const isLlm = hist.mode === 'llm_openai';

  root.innerHTML = `
    <section class="grid-2-1">
      <div class="card">
        <div class="card-header">
          <div>
            <h2>Context-Grounded Operator Assistant</h2>
            <p class="card-desc">Directly reads SQLite telemetry, open faults, forecast metrics, and battery dispatch results before answering</p>
          </div>
          <span class="badge ${isLlm ? 'badge-ok' : 'badge-warn'}">${isLlm ? 'LLM-Assisted (OpenAI)' : 'Rule-Based Engine (Offline)'}</span>
        </div>

        <div class="prompt-chips">
          ${QUICK_PROMPTS.map((p) => `<button type="button" class="chip" data-chip="${escapeHtml(p)}">${escapeHtml(p)}</button>`).join('')}
        </div>

        <div class="chat-panel">
          <div class="chat-log" id="chat-log" role="log" aria-live="polite" aria-label="Operator assistant conversation"></div>
          <form class="chat-form" id="chat-form">
            <label for="chat-input" class="skip-link">Ask about microgrid status, faults, forecasts, or storage</label>
            <input type="text" id="chat-input" placeholder="Ask about active faults, forecast RMSE, battery SoC, or CO₂ savings…" maxlength="1000" autocomplete="off">
            <button type="submit" class="btn btn-primary" id="chat-send">Send</button>
          </form>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2>Operational Audit Reports</h2>
            <p class="card-desc">Download traceable CSV and JSON exports for review or documentation</p>
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:10px;">
          <a href="/api/reports/telemetry.csv?limit=2000" class="btn btn-secondary">Download Fleet Telemetry (CSV)</a>
          <a href="/api/reports/faults.csv" class="btn btn-secondary">Download Fault &amp; Maintenance Log (CSV)</a>
          <button type="button" class="btn btn-primary" id="btn-audit-json">Download Executive Audit (JSON)</button>
        </div>
        <hr style="border:none;border-top:1px solid var(--border);margin:18px 0;">
        <h3 style="font-size:13px;margin:0 0 8px;">Grounding &amp; Transparency</h3>
        <ul class="note-list">
          <li>All assistant replies render safely via <code>textContent</code> (XSS-immune).</li>
          <li>When <code>OPENAI_API_KEY</code> is unset or unreachable, responses come from GridLens's deterministic rule engine and are explicitly badged.</li>
          <li>CSV exports neutralize spreadsheet formula injection (<code>=</code>, <code>+</code>, <code>-</code>, <code>@</code> prefixes).</li>
          <li>Backwards-compatible with original <code>POST /ai</code> endpoint.</li>
        </ul>
      </div>
    </section>
  `;

  const log = root.querySelector('#chat-log');
  const form = root.querySelector('#chat-form');
  const input = root.querySelector('#chat-input');
  const sendBtn = root.querySelector('#chat-send');

  function appendMsg(role, content, modeLabel = null) {
    const bubble = document.createElement('div');
    bubble.className = `chat-msg ${role}`;
    const body = document.createElement('div');
    body.textContent = content;
    bubble.appendChild(body);
    if (modeLabel) {
      const meta = document.createElement('div');
      meta.className = 'chat-meta';
      meta.textContent = modeLabel;
      bubble.appendChild(meta);
    }
    log.appendChild(bubble);
    log.scrollTop = log.scrollHeight;
    return bubble;
  }

  if (hist.messages.length === 0) {
    appendMsg(
      'assistant',
      'GridLens Assistant ready. I inspect your live telemetry, open faults, forecasting leaderboard, and storage simulation results. Choose a prompt above or enter a question.',
      isLlm ? 'Mode: OpenAI (grounded)' : 'Mode: Rule-Based Offline Engine'
    );
  } else {
    for (const m of hist.messages) {
      appendMsg(m.role, m.content, m.role === 'assistant' && m.mode ? `Mode: ${m.mode}` : null);
    }
  }

  let busy = false;
  async function submitPrompt(text) {
    const trimmed = text.trim();
    if (!trimmed || busy) return;
    busy = true;
    sendBtn.disabled = true;
    input.value = '';
    appendMsg('user', trimmed);
    const pending = appendMsg('assistant', 'Analyzing current microgrid telemetry…');

    try {
      const res = await api.askAssistant(trimmed);
      pending.remove();
      appendMsg('assistant', res.reply, `Mode: ${res.mode} — ${res.providerNote}`);
    } catch (err) {
      pending.remove();
      appendMsg('assistant', `Error: ${err.message}`, 'Request failed');
      showToast(err.message, 'error');
    } finally {
      busy = false;
      sendBtn.disabled = false;
      input.focus();
    }
  }

  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    submitPrompt(input.value);
  });

  root.querySelectorAll('[data-chip]').forEach((chip) => {
    chip.addEventListener('click', () => submitPrompt(chip.dataset.chip));
  });

  root.querySelector('#btn-audit-json')?.addEventListener('click', async () => {
    try {
      const report = await api.auditReport(168);
      triggerDownload(
        `gridlens-audit-${new Date().toISOString().slice(0, 10)}.json`,
        JSON.stringify(report, null, 2),
        'application/json'
      );
      showToast('Executive audit JSON downloaded.', 'ok');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}
