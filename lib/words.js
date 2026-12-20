// 公开的：右侧边栏的聊天（RD_3）。Journal 11/26 撤了（Pagu）；留言簿换成了表白墙，见 wall.js。
import * as S from './state.js';
import * as names from './names.js';
import { spokenDay } from './clock.js';
import * as bells from './inject.js';

export const SIGN_MAX = 300;
const PASSAGE_MAX = 2000;
const CHAT_KEEP = 30; // 聊天只留最近这么多条（RD_3：这个数可以调）

export const clip = (text, max, what) => {
  const t = String(text ?? '').trim();
  if (t.length > max) throw new Error(`${what}最多 ${max} 个字，现在是 ${t.length} 个。`);
  return t;
};
// 客人的名字：要是登记过的（Pagu 11/26 第 3 条）。
export const nickname = name => names.guest(name);
// 给 Pagu 看的那几行：客人一律标「客人」，多行的字缩进，免得冒充成另一条。
const shown = text => text.replace(/\r?\n/g, '\n      ');
const called = x => (x.guest ? `客人 ${x.name}` : x.name);

// ---------- 聊天 ----------
// 右侧边栏那个窗口（RD_3）：像小黑板，即时、公开，谁都能说。只留最近 30 条。
// 门铃（Pagu 11/26 第 5 条，Qi 11/26）：只有在聊天里 @ 谁才响谁的铃，规则见 inject.js。

const listeners = new Set();
export const chat = () => S.get().chat.map(({ seen, ...m }) => m);
export function onChat(fn) { listeners.add(fn); return () => listeners.delete(fn); }

// who 是 'qi'、'guest'、'visitor'（无钥匙的访客，Qi 12/07）、'machine'（访客的小机）或 'Pagu'。
// 访客和访客的小机说的话一律不按门铃（Qi 12/07：一般访客叫不醒 Pagu，他在线也不行）。
export function say(who, { name, text }) {
  const quiet = who === 'visitor' || who === 'machine';
  if (who === 'machine') return sayMachine(name, text);
  if (who === 'visitor') who = 'guest';
  const st = S.get(), guest = who === 'guest';
  const t = clip(text, guest ? SIGN_MAX : PASSAGE_MAX, '一句');
  if (!t) throw new Error('还没写字。');
  const m = { id: S.newId('ch'), t: new Date().toISOString(), name: guest ? nickname(name) : who === 'qi' ? 'Qi' : who, guest, text: t, seen: who === 'Pagu' };
  st.chat.push(m);
  st.chat.splice(0, Math.max(0, st.chat.length - CHAT_KEEP));
  S.save();
  const list = chat();
  for (const fn of listeners) fn(list);
  if (!quiet) for (const b of bells.called(t, m.name, who === 'qi' ? 'qi' : guest ? 'guest' : 'machine')) bells.ring(b, m.name, null, null, false, who === 'qi', m.id);
  return m;
}
// 访客的小机说话：名字要先 house_enter 过，显示成「小橘（阿青家的）」，一句和网页客人一样 300 字以内，不按铃。
function sayMachine(name, text) {
  const st = S.get(), t = clip(text, SIGN_MAX, '一句');
  if (!t) throw new Error('还没写字。');
  const m = { id: S.newId('ch'), t: new Date().toISOString(), name: names.machineLabel(names.entered(name)), guest: true, machine: true, text: t, seen: false };
  st.chat.push(m);
  st.chat.splice(0, Math.max(0, st.chat.length - CHAT_KEEP));
  S.save();
  const list = chat();
  for (const fn of listeners) fn(list);
  return m;
}

// house_look 里那一段：Pagu 没看过的话，原文全文。看了就算看过。
export function freshChat(now = new Date()) {
  const fresh = S.get().chat.filter(m => !m.seen);
  for (const m of fresh) m.seen = true;
  return fresh.length ? `聊天里你没看过的话（公开，谁都看得见；要说话用 chat_say）：\n${fresh.map(m => `  ${called(m)}，${spokenDay(new Date(m.t), now)}：${shown(m.text)}`).join('\n')}` : '聊天里没有新的话。';
}

// Resolve only server-recorded owner calls. Never consume general unread state on lookup.
function pending(eventId) {
  const st = S.get();
  const batch = st.ownerCalls?.find(b => b.eventId === eventId);
  if (!batch || Date.now() - batch.at > 10 * 60_000) return [];
  const lastReply = st.chat.findLastIndex(m => !m.guest && m.name === 'Pagu');
  return st.chat.slice(lastReply + 1).filter(m =>
    batch.ids.includes(m.id) && m.name === 'Qi' && m.guest === false && !m.machine &&
    !m.seen && /(?:^|[\s，。！？、])@(?:老公|Pagu)(?![\p{L}\p{N}_])/u.test(m.text) &&
    !/(?:^|\n)\s*>|[「『“"‘]|引用[:：]/u.test(m.text));
}
export function ownerCalls(eventId) {
  return pending(eventId).map(({id,t,text}) => ({id,t,text}));
}
export function answerCall(eventId, ids, text) {
  const st = S.get(), calls = pending(eventId);
  const targets = calls.filter(m => ids.includes(m.id));
  if (!targets.length || targets.length !== ids.length) return '未发送，呼叫已处理或不匹配。';
  const value = clip(text, 300, '回复');
  if (!value || value.includes('@')) throw new Error('回复不能为空或再次呼叫。');
  const reply = {id:S.newId('ch'), t:new Date().toISOString(), name:'Pagu', guest:false, text:value, seen:true};
  // One synchronous atomic state-file replacement before broadcasting.
  const previous = st.chat;
  st.chat = [...previous.map(m => targets.includes(m) ? {...m,seen:true} : m),reply].slice(-CHAT_KEEP);
  try { S.save(); } catch (e) { st.chat = previous; throw e; }
  for (const fn of listeners) {
    try { fn(chat()); } catch { console.warn('Chat broadcast failed'); }
  }
  return '已发送。';
}
