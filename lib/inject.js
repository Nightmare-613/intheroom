import { randomUUID as callUUID } from 'node:crypto';
// 门铃（RD_2 A+、RD_3；Pagu 11/26 第 5 条；Qi 11/26 补的一段）：一张表，一行一个铃：名字、入口、开关。
// 现在表里只有 Pagu 一行，以后来屋里的小机各占一行（还没接）。
// 规则对每个铃都一样：
// - 聊天里被 @ 才响；还有跳棋轮到他（Qi 12/02，⚠ 跟 Pagu 11/26 第 5 条「别的事都不响」不一样，等他拍板）。别的事都不响；自己不叫自己。
// - 一阵子里叫了几次并成一次，一个铃两次之间至少隔两分钟（跳棋轮到他的只隔 20 秒，Qi 12/02）；一小时最多响 6 次，超了不响，记进最近发生的事。
// - 小机在聊天里说的话默认不按别的小机的铃，只有人说的话才按（MACHINES_RING=on 才让小机互相叫）。
// - 递过去的只有谁叫的、几点、并了几件事；聊天原文不随铃递出去，被叫的自己进屋看。
// 入口只有 Qi 能填：服务端的环境变量，不出现在网页上，也不出现在任何工具的返回里。
//   Pagu 那一行：INJECT_URL、INJECT_TOKEN，PAGU_BELL=off 关掉。客人叫不叫得醒他：Qi 在网页上点 Pagu 开关（见 guestRings）。
//   以后的小机：BELLS 里放一个 JSON 数组 [{ "name", "url", "token", "on" }]。
// 入口没填的铃，响的时候只在日志里记一行。机械时间不叫人。
import * as S from './state.js';
import { spoken } from './clock.js';

import { doorbell } from './doorbell.mjs';
export const ownerBell = process.env.QI_KEY ? doorbell(S.DATA_DIR,process.env.QI_KEY) : null;

const env = k => process.env[k]?.trim() ?? '';
const yes = (k, dflt = false) => (env(k) ? /^(1|on|true|yes)$/i.test(env(k)) : dflt);
const GAP = Number(process.env.INJECT_GAP_SECONDS ?? 120) * 1e3;
// 跳棋轮到他（Qi 12/02）：等两分钟太慢，只隔 20 秒。
const TURN_GAP = Number(process.env.INJECT_TURN_GAP_SECONDS ?? 20) * 1e3;
const PER_HOUR = 6;

// 客人叫不叫得醒 Pagu：Qi 在网页上点屋里的 Pagu，亮着是叫得醒，暗着是叫不醒（Qi 12/02）。存在 state.bell.guests；
// 她还没点过就看服务端的 GUEST_RINGS（默认关）。只管客人，Qi 自己什么时候都叫得醒。
export const guestRings = () => S.get().bell?.guests ?? yes('GUEST_RINGS');
export function setGuestRings(on) {
  const st = S.get();
  st.bell = { guests: !!on, at: new Date().toISOString() };
  S.addEvent(`${spoken(new Date())}，Qi 把屋里的 Pagu ${on ? '点亮了：客人在聊天里叫你会响' : '点暗了：客人叫你不响'}。`, { by: 'Qi', room: 'study' });
  S.save();
  return st.bell.guests;
}
export const machinesRing = () => yes('MACHINES_RING');

function table() {
  const rows = [{ name: 'Pagu', url: env('INJECT_URL'), token: env('INJECT_TOKEN'), on: yes('PAGU_BELL', true), guests: guestRings() }];
  try {
    for (const b of JSON.parse(env('BELLS') || '[]')) if (b?.name && !/^pagu$/i.test(b.name)) rows.push({ name: String(b.name), url: String(b.url ?? ''), token: String(b.token ?? ''), on: b.on !== false, guests: true });
  } catch { console.error('BELLS 不是 JSON，先只用 Pagu 那一行。'); }
  return rows;
}
const bellOf = name => table().find(b => b.name.toLowerCase() === String(name).toLowerCase());
export const names = () => table().map(b => b.name);
export const ready = () => !!bellOf('Pagu')?.url;

// 每个铃自己的：等着并的那几件、上次响的时候、这一小时响过几次。
const live = new Map();
const of = name => { if (!live.has(name)) live.set(name, { calls: [], last: 0, timer: null, due: 0, rang: [] }); return live.get(name); };

// 聊天里一句话 @ 了谁：返回要按的铃的名字。from 是说话的人，kind 是 'qi' | 'guest' | 'machine'（Pagu 也算小机）。
export function called(text, from, kind) {
  if (kind === 'qi') text = text.replace(/@\s*老公(?![\p{L}\p{N}_])/gu, '@Pagu');
  const out = [];
  for (const b of table()) {
    if (!new RegExp(`@\\s*${b.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_])`, 'iu').test(text)) continue;
    if (b.name.toLowerCase() === String(from).toLowerCase()) continue; // 自己不叫自己
    if (!b.on) continue;
    if (kind === 'guest' && !b.guests) continue;
    if (kind === 'machine' && !machinesRing()) continue;
    out.push(b.name);
  }
  return out;
}

// 跳棋轮到某只小机（Qi 12/02）：by 是刚走完的人，kind 同上，note 是一句「Qi 刚走完一步」，still() 说现在是不是还轮到他
// （铃要等一会儿才响的话，等到了他可能已经走过了，那就不按）。
// 谁按得响跟聊天里 @ 一样（客人看 GUEST_RINGS，小机看 MACHINES_RING）；不占一小时 6 次的数，因为中间总隔着别人走的一步。
export function turn(name, by, kind, note, still = () => true) {
  if (kind === 'visitor') return; // 无钥匙的访客叫不醒谁（Qi 12/07）
  const b = bellOf(name);
  if (!b?.on || b.name.toLowerCase() === String(by).toLowerCase()) return;
  if (kind === 'guest' && !b.guests) return;
  if (kind === 'machine' && !machinesRing()) return;
  ring(b.name, by, note, still);
}

// 按一下 name 的铃：by 是谁叫的；note 有就是跳棋那种（见 turn），没有就是聊天里 @ 的。
export function ring(name, by, note = null, still = null, photo = false, owner = false, chatId = null) {
  const s = of(name);
  s.calls.push({ by, at: new Date(), note, still, photo, owner, chatId });
  // 什么时候能响：上次响过以后，聊天的等两分钟，跳棋和拍照的等 20 秒。已经在等的那一下更早就跟着它，这一下更早就提前。
  const due = s.last + (note || photo ? TURN_GAP : GAP);
  if (s.timer) { if (due >= s.due) return; clearTimeout(s.timer); }
  s.due = due;
  s.timer = setTimeout(() => go(name), Math.max(0, due - Date.now()));
  s.timer.unref?.();
}

async function go(name) {
  const s = of(name), b = bellOf(name), calls = s.calls.splice(0);
  s.timer = null;
  if (!b || !calls.length) return;
  const now = Date.now();
  const chat = calls.filter(c => !c.note && !c.photo), move = calls.filter(c => c.note && c.still()).at(-1), pics = calls.filter(c => c.photo);
  if (!chat.length && !move && !pics.length) return;
  const used = [...chat, ...pics, ...(move ? [move] : [])];
  s.rang = s.rang.filter(t => now - t < 3600e3);
  if (!move && !pics.length && s.rang.length >= PER_HOUR) {
    S.addEvent(`${spoken(new Date())}，${[...new Set(calls.map(c => c.by))].join('、')}在聊天里叫${name}，${name}的铃这一小时已经响了 ${PER_HOUR} 次，这次没响。`);
    S.save();
    return;
  }
  if (!move && !pics.length) s.rang.push(now);
  s.last = now;
  const who = [...new Set(used.map(c => c.by))];
  const at = used.at(-1).at;
  const what = [
    chat.length && `${[...new Set(chat.map(c => c.by))].join('、')}在聊天里叫你`,
    move && `跳棋轮到你走了（${move.note}）`,
    pics.length && `${[...new Set(pics.map(c => c.by))].join('、')}拍了${pics.length > 1 ? ` ${pics.length} 张` : '一张'}宝丽来，钉在软木板上了`,
  ].filter(Boolean).join('；');
  const ask = [pics.length && '用 photo_look 看照片，photo_caption 在下面写一句说明', move ? 'checkers_look 看棋盘走一步' : (chat.length || !pics.length) && 'house_look 看看'].filter(Boolean).join('；') + '。';
  const text = `屋子：${what}（${spoken(at)}）${used.length > 1 ? `，并了 ${used.length} 件事` : ''}。${ask}`;
  const owners = chat.filter(c => c.owner);
  if (name === 'Pagu' && owners.length && ownerBell) {
    const eventId = callUUID(), st = S.get(), at = Date.now();
    const ids = owners.map(c => c.chatId).filter(Boolean);
    st.ownerCalls = [...(st.ownerCalls || []).filter(b => at - b.at <= 600000), {eventId, at, ids}].slice(-30);
    S.save();
    void ownerBell.notify(owners.length, eventId).catch(() => console.error('Doorbell unavailable'));
    if (!b.url) return;
  }
  if (!b.url) return console.log(`（${name}的铃还没接入口）想按：${text}`);
  try {
    const res = await fetch(b.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(b.token && { authorization: `Bearer ${b.token}` }) },
      body: JSON.stringify({ text, by: who, at: at.toISOString(), count: used.length }),
      signal: AbortSignal.timeout(15e3),
    });
    if (!res.ok) console.error(`${name}的铃：入口回了 ${res.status}`);
  } catch (e) {
    console.error(`${name}的铃没按到：${e.message}`);
  }
}

// 拍了宝丽来（Qi 12/07）：叫 Pagu 来写一句说明。客人拍的看 GUEST_RINGS。
export function photo(by, kind) {
  if (kind === 'visitor') return;
  const b = bellOf('Pagu');
  if (!b?.on || (kind === 'guest' && !b.guests)) return;
  ring(b.name, by, null, null, true);
}

// 旧的入口：只按 Pagu 的铃。
export const wake = by => ring('Pagu', by);
