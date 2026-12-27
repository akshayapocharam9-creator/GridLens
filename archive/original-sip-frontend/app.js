// DOM Elements
const batteryEl = document.getElementById("battery");
const powerEl = document.getElementById("power");
const efficiencyEl = document.getElementById("efficiency");
const loadEl = document.getElementById("load");
const batteryBar = document.getElementById("battery-bar");
const loadBar = document.getElementById("load-bar");
const chatWindow = document.getElementById("chat");
const chatInput = document.getElementById("chat-input");
const sendBtn = document.getElementById("send-btn");
const alertBox = document.getElementById("alert");
const clockEl = document.getElementById("clock");
const loader = document.getElementById("loader");

// Initialize Chart.js with Cyberpunk Styling
const ctx = document.getElementById('chart').getContext('2d');

const gradient = ctx.createLinearGradient(0, 0, 0, 400);
gradient.addColorStop(0, 'rgba(0, 229, 255, 0.5)');
gradient.addColorStop(1, 'rgba(0, 229, 255, 0.0)');

let chartData = {
  labels: [],
  datasets: [{
    label: "Grid Output (kW)",
    data: [],
    borderColor: "#00e5ff",
    backgroundColor: gradient,
    borderWidth: 2,
    pointBackgroundColor: "#fff",
    pointBorderColor: "#00e5ff",
    pointRadius: 3,
    pointHoverRadius: 6,
    fill: true,
    tension: 0.4
  }]
};

const chartOptions = {
  responsive: true,
  maintainAspectRatio: false,
  plugins: {
    legend: { display: false },
    tooltip: {
      backgroundColor: 'rgba(16, 21, 38, 0.9)',
      titleColor: '#00e5ff',
      bodyColor: '#fff',
      borderColor: 'rgba(0,229,255,0.3)',
      borderWidth: 1,
      padding: 10,
      displayColors: false
    }
  },
  scales: {
    y: {
      beginAtZero: true,
      suggestedMax: 10,
      grid: { color: 'rgba(255,255,255,0.05)', drawBorder: false },
      ticks: { color: '#8a9bb1', font: { family: 'JetBrains Mono' } }
    },
    x: {
      grid: { display: false, drawBorder: false },
      ticks: { color: '#8a9bb1', font: { family: 'JetBrains Mono' } }
    }
  },
  animation: { duration: 400 }
};

const chart = new Chart(ctx, {
  type: "line",
  data: chartData,
  options: chartOptions
});

// Remove loader after 1.5s
setTimeout(() => {
  loader.style.opacity = '0';
  setTimeout(() => loader.style.display = 'none', 800);
}, 1500);

// Update Clock
setInterval(() => {
  const now = new Date();
  clockEl.innerText = now.toLocaleTimeString('en-US', { hour12: false });
}, 1000);

// ---------------- TELEMETRY ENGINE ----------------
// We use a frontend simulation interval to map to the 1s interval request, 
// as backend doesn't have telemetry route in this version, it strictly serves /ai.
function generateTelemetry() {
  let battery = Math.max(0, Math.min(100, (Math.random() * 20 + 85))); // Stays 85-100 normally, drop occasionally
  let power = (Math.random() * 4 + 4).toFixed(2); // 4 - 8 kW
  let efficiency = Math.random() * 10 + 90; // 90-100%
  let load = Math.random() * 40 + 30; // 30-70%
  
  // Occasional voltage drop for drama
  if(Math.random() > 0.95) battery = Math.random() * 15; 

  // Update DOM
  batteryEl.innerHTML = `${battery.toFixed(0)}<span class="unit">%</span>`;
  powerEl.innerHTML = `${power}<span class="unit">kW</span>`;
  efficiencyEl.innerHTML = `${efficiency.toFixed(1)}<span class="unit">%</span>`;
  loadEl.innerHTML = `${load.toFixed(0)}<span class="unit">%</span>`;

  // Bars
  batteryBar.style.width = `${battery}%`;
  loadBar.style.width = `${load}%`;

  // Alert logic
  if (battery < 15) {
    alertBox.style.display = "flex";
    batteryBar.classList.replace('cyan-fill', 'red-fill');
    document.getElementById('battery').parentElement.classList.add('caution-border');
  } else {
    alertBox.style.display = "none";
    batteryBar.classList.replace('red-fill', 'cyan-fill');
    document.getElementById('battery').parentElement.classList.remove('caution-border');
  }

  // Warning for high load
  const loadCard = document.getElementById('load-card');
  if (load > 65) {
     loadCard.classList.add('caution-border');
  } else {
     loadCard.classList.remove('caution-border');
  }

  // Update Chart
  const timeStr = new Date().toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute:'2-digit', second:'2-digit' });
  chartData.labels.push(timeStr);
  chartData.datasets[0].data.push(power);

  if (chartData.labels.length > 20) {
    chartData.labels.shift();
    chartData.datasets[0].data.shift();
  }
  chart.update('none'); // Update smoothly without full animation reset
}

setInterval(generateTelemetry, 1000);
generateTelemetry(); // initial run

// ---------------- AI CHAT SYSTEM ----------------
function appendMessage(sender, text) {
  const msgDiv = document.createElement("div");
  msgDiv.className = `chat-message ${sender}`;
  const avatar = sender === 'user' ? '🧑' : '🤖';
  msgDiv.innerHTML = `
    <div class="avatar">${avatar}</div>
    <div class="bubble">${text}</div>
  `;
  chatWindow.appendChild(msgDiv);
  chatWindow.scrollTop = chatWindow.scrollHeight;
  return msgDiv;
}

async function askAI(message) {
  if (!message.trim()) return;

  // Render User Message
  appendMessage('user', message);
  chatInput.value = "";

  // Render Typing Indicator
  const typingDiv = appendMessage('ai', 'Processing telemetry...');
  typingDiv.classList.add('typing');

  try {
    const res = await fetch("http://localhost:5000/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message })
    });

    const data = await res.json();
    chatWindow.removeChild(typingDiv);

    if (res.ok) {
      appendMessage('ai', data.reply);
    } else {
      appendMessage('ai', `Error: ${data.error || 'Connection failed.'}`);
    }
  } catch (err) {
    chatWindow.removeChild(typingDiv);
    appendMessage('ai', '⚠ Critical Error: Cannot reach AI Core (Is the backend server running on port 5000?)');
    console.error(err);
  }
}

// Event Listeners
sendBtn.addEventListener("click", () => askAI(chatInput.value));
chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    askAI(chatInput.value);
  }
});