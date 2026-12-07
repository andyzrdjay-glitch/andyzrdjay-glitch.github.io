/**
 * Tesla Fleet MCP Server — 零依赖，纯 Node.js v24 内置 fetch
 * 直连 Tesla Fleet API（中国区：fleet-api.prd.cn.vn.cloud.tesla.cn）
 * 
 * 配置读取顺序：
 *   1. /Users/mumu/Desktop/Pizza/config/credentials/tesla.json
 *      { "clientId": "...", "clientSecret": "...", "accessToken": "...", "refreshToken": "...", "region": "cn" }
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const CONFIG_PATH = fileURLToPath(new URL("../../config/credentials/tesla.json", import.meta.url));

// --- Config ---
function loadConfig() {
  if (!existsSync(CONFIG_PATH)) return null;
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    if (!raw.accessToken) return null;
    return raw;
  } catch { return null; }
}

let config = loadConfig();

// --- Region URLs ---
const REGIONS = {
  cn: {
    fleet: "https://fleet-api.prd.cn.vn.cloud.tesla.cn",
    auth: "https://auth.tesla.cn",
  },
  na: {
    fleet: "https://fleet-api.prd.na.vn.cloud.tesla.com",
    auth: "https://auth.tesla.com",
  },
  eu: {
    fleet: "https://fleet-api.prd.eu.vn.cloud.tesla.com",
    auth: "https://auth.tesla.com",
  },
};

function getRegion() {
  const r = config?.region || "cn";
  return REGIONS[r] || REGIONS.cn;
}

// --- Token refresh ---
async function refreshTokenIfNeeded() {
  if (!config) return;
  // Check if token is expired (simple heuristic: if we have refresh token, try refresh on 401)
  // For now, just use the access token as-is. User can re-auth if needed.
}

// --- API helpers ---
async function fleetGet(path) {
  const region = getRegion();
  const url = `${region.fleet}${path}`;
  const res = await fetch(url, {
    headers: {
      "Authorization": `Bearer ${config.accessToken}`,
      "Content-Type": "application/json",
    },
  });
  if (res.status === 401 && config.refreshToken && config.clientId && config.clientSecret) {
    // Try refresh
    const refreshed = await doRefresh();
    if (refreshed) {
      return fleetGet(path); // retry once
    }
  }
  const json = await res.json();
  return json;
}

async function fleetPost(path, body) {
  const region = getRegion();
  const url = `${region.fleet}${path}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${config.accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (res.status === 401 && config.refreshToken && config.clientId && config.clientSecret) {
    const refreshed = await doRefresh();
    if (refreshed) return fleetPost(path, body);
  }
  const json = await res.json();
  return json;
}

async function doRefresh() {
  try {
    const region = getRegion();
    const res = await fetch(`${region.auth}/oauth2/v3/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: config.clientId,
        client_secret: config.clientSecret,
        refresh_token: config.refreshToken,
      }),
    });
    const data = await res.json();
    if (data.access_token) {
      config.accessToken = data.access_token;
      if (data.refresh_token) config.refreshToken = data.refresh_token;
      saveConfig();
      return true;
    }
  } catch {}
  return false;
}

function saveConfig() {
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
}

// --- MCP Protocol (stdio JSON-RPC) ---
const TOOLS = [
  {
    name: "tesla_list_vehicles",
    description: "列出 Tesla 账号下所有车辆（VIN、型号、状态）",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "tesla_get_vehicle",
    description: "获取指定车辆的详细信息（需要 vin 参数）",
    inputSchema: {
      type: "object",
      properties: { vin: { type: "string", description: "车辆 VIN" } },
      required: ["vin"],
    },
  },
  {
    name: "tesla_get_vehicle_data",
    description: "获取车辆实时数据：电量、里程、温度、锁状态、充电状态、位置等（需要 vin）",
    inputSchema: {
      type: "object",
      properties: {
        vin: { type: "string", description: "车辆 VIN" },
      },
      required: ["vin"],
    },
  },
  {
    name: "tesla_wake",
    description: "唤醒休眠中的车辆（需要 vin）",
    inputSchema: {
      type: "object",
      properties: { vin: { type: "string", description: "车辆 VIN" } },
      required: ["vin"],
    },
  },
  {
    name: "tesla_vehicle_state",
    description: "获取车辆在线/休眠/离线状态（轻量查询，需要 vin）",
    inputSchema: {
      type: "object",
      properties: { vin: { type: "string", description: "车辆 VIN" } },
      required: ["vin"],
    },
  },
];

async function handleRequest(msg) {
  const { method, params, id } = msg;

  if (method === "initialize") {
    return {
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "tesla-fleet", version: "1.0.0" },
      },
    };
  }

  if (method === "notifications/initialized") {
    return null; // no response needed
  }

  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }

  if (method === "tools/call") {
    const { name, arguments: args } = params;
    let result;
    try {
      result = await executeTool(name, args || {});
    } catch (e) {
      result = { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true };
    }
    return { jsonrpc: "2.0", id, result };
  }

  // Unknown method
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
}

async function executeTool(name, args) {
  switch (name) {
    case "tesla_list_vehicles": {
      const data = await fleetGet("/api/1/vehicles");
      const vehicles = (data.response || []).map(v => ({
        id: v.id, vin: v.vin,
        display_name: v.display_name,
        model: v.model ? `${v.model.id}` : null,
        color: v.color_name,
        state: v.state,
        in_service: v.in_service,
      }));
      return { content: [{ type: "text", text: JSON.stringify(vehicles, null, 2) }] };
    }

    case "tesla_get_vehicle": {
      const data = await fleetGet(`/api/1/vehicles/${args.vin}`);
      return { content: [{ type: "text", text: JSON.stringify(data.response || data, null, 2) }] };
    }

    case "tesla_get_vehicle_data": {
      // Wake first if needed
      const state = await fleetGet(`/api/1/vehicles/${args.vin}`);
      const vehicleState = state?.response?.state;
      if (vehicleState === "asleep" || vehicleState === "offline") {
        await fleetPost(`/api/1/vehicles/${args.vin}/wake_up`, {});
        await delay(3000);
      }
      const data = await fleetGet(`/api/1/vehicles/${args.vin}/vehicle_data`);
      return { content: [{ type: "text", text: JSON.stringify(data.response || data, null, 2) }] };
    }

    case "tesla_wake": {
      const data = await fleetPost(`/api/1/vehicles/${args.vin}/wake_up`, {});
      return { content: [{ type: "text", text: JSON.stringify(data.response || data, null, 2) }] };
    }

    case "tesla_vehicle_state": {
      const data = await fleetGet(`/api/1/vehicles/${args.vin}`);
      const r = data.response || {};
      return { content: [{ type: "text", text: JSON.stringify({ state: r.state, online: r.in_service }, null, 2) }] };
    }

    default:
      return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  }
}

// --- Main: stdio JSON-RPC loop ---
async function main() {
  const rl = createInterface({ input: process.stdin, terminal: false });
  let buffer = "";

  rl.on("line", async (line) => {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line);
      const response = await handleRequest(msg);
      if (response) {
        process.stdout.write(JSON.stringify(response) + "\n");
      }
    } catch (e) {
      // parse error
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
    }
  });

  rl.on("end", () => process.exit(0));
}

main().catch(e => { console.error(e); process.exit(1); });