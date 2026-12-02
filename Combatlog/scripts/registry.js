// Shared add-on registry (same file in every pack). Each pack runs in its own script context and cannot read another
// pack's world properties, so the packs talk through script events (namespace "zc"):
//   zc:registry_hello    {"addon":"Border","perms":[{"tag":"zc:border_bypass","label":"...","bit":8}],"modules":"zc:bordermodules"}
//                        a pack says what it has: its permission tags (for /zc:perms) and its modules command (for
//                        /zc:modules). Sent on the first tick and again every time someone asks.
//   zc:registry_request  (empty) asks every pack to send its hello again. Essentials sends it on its first tick, so the
//                        load order of the packs does not matter.
//   zc:modules_open      {"addon":"Border","player":"<player id>"} asks that pack to open its modules menu for that
//                        player (used by /zc:modules in Essentials).
//   zc:audit             player|action|target|detail: a staff action (a setting changed, a command run). Essentials
//                        writes it to its log as a STAFF line and, with its "console" module on, to the server
//                        console / ContentLog file. AdminTools sends the same event.
// A pack that is not installed simply never says hello, so its permissions and modules are not shown.
//
// Third-party packs can join too: send zc:registry_hello in the format above (one message per pack, at most 2048
// characters) and answer zc:registry_request.
//
// API:
//   announcePerms(addon, [{ tag, label, bit? }])   this pack's permission tags (bit: AdminTools zc:p.<hex> bit, if any)
//   announceModules(addon, command, open)          this pack's modules command and the function that opens its menu
//   addons                                         Map addon -> { perms, modules } of every pack heard so far (this one too)
//   requestHello()                                 ask every pack to say hello again
//   openModules(addon, player)                     open that pack's modules menu for a player (here or in its own pack)
//   audit(who, action, target?, detail?)           log a staff action (who: a player, or a name; undefined = Console)
//   onAudit(fn)                                    Essentials only: take this pack's own audits directly (fn(player,
//                                                  action, target, detail)) instead of through the script event
import { world, system, CommandPermissionLevel } from "@minecraft/server";

const HELLO = "zc:registry_hello";
const REQUEST = "zc:registry_request";
const OPEN = "zc:modules_open";

const self = { addon: undefined, perms: [], modules: undefined, open: undefined };
export const addons = new Map();
const listeners = [];
export function onRegistryChange(fn) { listeners.push(fn); }

const str = (v, max) => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);
// Only well-formed entries are kept: a bad message from another pack must not break the menus.
function clean(o) {
  const addon = str(o?.addon, 32);
  if (!addon) return undefined;
  const perms = [];
  if (Array.isArray(o.perms)) for (const p of o.perms.slice(0, 32)) {
    const tag = str(p?.tag, 64);
    if (!tag || !/^[\w:.\-]+$/.test(tag) || perms.some((x) => x.tag === tag)) continue;
    const bit = Number.isInteger(p.bit) && p.bit >= 0 && p.bit < 31 ? p.bit : undefined;
    perms.push({ tag, label: str(p.label, 200) ?? tag, bit, addon });
  }
  const modules = typeof o.modules === "string" && /^[a-z0-9_]+:[a-z0-9_]+$/.test(o.modules) ? o.modules : undefined;
  return { addon, perms, modules };
}
function store(o) {
  const c = clean(o);
  if (!c) return;
  addons.set(c.addon, c);
  for (const fn of listeners) { try { fn(c); } catch { } }
}

let pending = false;
function hello() {
  if (!self.addon || pending) return;
  pending = true;
  system.run(() => {
    pending = false;
    const msg = { addon: self.addon, perms: self.perms.map(({ tag, label, bit }) => (bit === undefined ? { tag, label } : { tag, label, bit })), modules: self.modules };
    store(msg); // this pack's own entry, even if script events fail
    try { system.sendScriptEvent(HELLO, JSON.stringify(msg)); } catch (e) { console.warn(`[${self.addon}] registry hello failed: ${e}`); }
  });
}

export function announcePerms(addon, perms) {
  self.addon = addon;
  self.perms = perms;
  hello();
}
export function announceModules(addon, command, open) {
  self.addon = addon;
  self.modules = command;
  self.open = open;
  hello();
}
export function requestHello() {
  system.run(() => { try { system.sendScriptEvent(REQUEST, ""); } catch { } });
}

// Staff actions. Essentials logs them; another pack sends them as the zc:audit script event. If Essentials has not said
// hello (not installed), the pack writes the line to the server console itself, so it still reaches the ContentLog.
const AUDIT = "zc:audit";
let auditSink;
export function onAudit(fn) { auditSink = fn; }
const field = (v, max) => String(v ?? "").replace(/§./g, "").replace(/[|\n\r]/g, " ").slice(0, max);
export function audit(who, action, target = "", detail = "") {
  let name = "Console";
  try { if (typeof who === "string") name = who; else if (who?.typeId === "minecraft:player") name = who.name; } catch { }
  const tag = self.addon ? `[${self.addon}] ` : "";
  const parts = [field(name, 64), field(tag + action, 120), field(target, 120), field(detail, 400)];
  // always a tick later: commands and before-events run where script events cannot be sent
  system.run(() => {
    if (auditSink) { try { auditSink(...parts); } catch { } return; }
    if (!addons.has("Essentials")) {
      try { console.warn(`[${self.addon ?? "ZephyCube"}] STAFF ${parts[0]} ${parts[1]}${parts[2] ? ` -> ${parts[2]}` : ""}${parts[3] ? `: ${parts[3]}` : ""}`); } catch { }
      return;
    }
    try { system.sendScriptEvent(AUDIT, parts.join("|")); } catch { }
  });
}

function isDirector(p) {
  try { return p.commandPermissionLevel >= CommandPermissionLevel.GameDirectors; } catch { return false; }
}
export function openModules(addon, player) {
  if (addon === self.addon && self.open) { system.run(() => { self.open(player)?.catch?.(() => { }); }); return; }
  try { system.sendScriptEvent(OPEN, JSON.stringify({ addon, player: player.id })); } catch { }
}

system.afterEvents.scriptEventReceive.subscribe((e) => {
  try {
    if (e.id === HELLO) { const o = JSON.parse(e.message); if (o?.addon !== self.addon) store(o); }
    else if (e.id === REQUEST) hello();
    else if (e.id === OPEN && self.open) {
      const o = JSON.parse(e.message);
      if (o?.addon !== self.addon) return;
      const p = world.getEntity(String(o.player));
      // same rule as the modules command itself: operators only
      if (p?.typeId === "minecraft:player" && isDirector(p)) self.open(p)?.catch?.(() => { });
    }
  } catch { }
}, { namespaces: ["zc"] });
