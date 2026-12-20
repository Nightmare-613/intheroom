// 一个进程：网页 + MCP + 机械时间。npm start 就起来。
import express from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as S from './lib/state.js';
import * as clock from './lib/clock.js';
import { buildServer, buildGuestServer, buildVisitorServer } from './lib/tools.js';
import * as door from './lib/door.js';
import * as B from './lib/worldbook.js';
import * as K from './lib/checkers.js';
import * as R from './lib/room.js';
import * as W from './lib/words.js';
import * as wall from './lib/wall.js';
import * as shelf from './lib/shelf.js';
import * as notes from './lib/notes.js';
import * as penpals from './lib/penpals.js';
import * as names from './lib/names.js';
import * as here from './lib/presence.js';
import { ownerBell, guestRings, setGuestRings, photo as ringPhoto } from './lib/inject.js';
import * as photos from './lib/photos.js';
import * as WX from './lib/weather.js';

// 两把钥匙：HOUSE_KEY 给串门的人，看得到屋子、留言簿、聊天和签到，能签留言簿、能说话，看不到便签；QI_KEY 是家里人的，网页全看、能写，MCP 也用它。
const QI_KEY = process.env.QI_KEY;
const HOUSE_KEY = process.env.HOUSE_KEY;
if (!QI_KEY || !HOUSE_KEY) {
  console.error('需要环境变量 QI_KEY 和 HOUSE_KEY。');
  process.exit(1);
}

S.load();
clock.start();
shelf.start(notes.mark);
notes.start();
penpals.start();

const app = express();
// Fly 前面有一层代理：客人的 IP 在 Fly-Client-IP 里。
app.set('trust proxy', true);
const ipOf = req => req.get('fly-client-ip') ?? req.ip ?? '';
// 谁来了：'qi'、'guest'（拿 HOUSE_KEY 的，以后的朋友）、'visitor'（什么钥匙都没带，访客的门开着，Qi 12/07）。带了钥匙但不对的不放进来。
const level = req => {
  const k = req.get('x-house-key') ?? req.query.key;
  if (k === QI_KEY) return 'qi';
  if (k === HOUSE_KEY) return 'guest';
  return !k && door.isOpen() ? 'visitor' : null;
};
// 往下传给各处的身份：访客在大多数地方和客人一样，只有几处收紧（标了「访客」的）。
const kindOf = who => (who === 'visitor' ? 'guest' : who);

app.use(express.static('public'));

app.get('/api/state', (req, res) => {
  const who = level(req);
  if (!who) return res.status(401).json({ error: '口令不对' });
  res.json({ who, guestRings: guestRings(), ...R.publicState(who === 'qi'), ...(who === 'qi' && { notesLink: notes.LINK, strays: notes.strays(), door: door.isOpen() }) });
});

// Qi 在网页上做的事。和 MCP 走同一套规则，只是身份是 Qi。
const qi = fn => async (req, res) => {
  if (level(req) !== 'qi') return res.status(401).json({ error: '只有 Qi 能做这件事' });
  try { res.json({ ok: true, result: (await fn(req.body ?? {})) ?? null }); } catch (e) { res.status(400).json({ error: e.message }); }
};
app.use('/api', express.json({ limit: '1mb' }));

// 推门：记一笔 Qi 回来过。
app.post('/api/visit', qi(() => { R.touch('Qi'); }));
// 屋里的 Pagu 亮 / 暗：客人叫不叫得醒他（Qi 12/02）。
app.post('/api/bell/guests', qi(({ on }) => setGuestRings(on)));
// 访客的门（Qi 12/07）：开着不带钥匙也能进，关上只认钥匙。
app.post('/api/door', qi(({ open }) => door.set(open)));
app.post('/api/notes/read', qi(() => R.readNotes()));
// 表白墙（Pagu 11/26 第 2 条）：Qi 能摘任何一张，摘下来的留在局面文件里。
app.post('/api/wall/take', qi(({ id }) => wall.take(id)));
// Qi 往抽屉里给 Pagu 塞便签（Pagu 11/26 第 10 条）。
app.post('/api/drawer/to-pagu', qi(({ text }) => { R.noteToPagu(text); }));
// 表白墙和聊天谁都能写（RD_3）：客人用客人钥匙，昵称必填。
// 访客会写东西的几件事按 IP 限一下（door.js）：limit 是 'write' 或 'name'。
const anyone = (fn, limit = null) => async (req, res) => {
  const who = level(req);
  if (!who) return res.status(401).json({ error: '口令不对' });
  if (who === 'visitor' && limit && !door.allow(limit, ipOf(req))) return res.status(429).json({ error: '做得太快了，歇一会儿再来。' });
  try { res.json({ ok: true, result: (await fn(who, req.body ?? {})) ?? null }); } catch (e) { res.status(400).json({ error: e.message }); }
};
app.post('/api/wall', anyone((who, body) => wall.post(who === 'qi' ? 'qi' : 'guest', body).note.id, 'write'));
// 相机（Qi 12/07）：拍一张宝丽来钉到软木板上，叫 Pagu 来写说明。照片文件名是随机的，网页上直接用 <img> 拿。
// 访客（Qi 12/07）能用相机，但照片只存在他自己的设备上，不上软木板、不叫 Pagu：网页上直接下载，不走这里。
app.post('/api/photo', anyone((who, body) => {
  if (who === 'visitor') throw new Error('访客拍的照片存在你自己的设备上，不上软木板。');
  const n = photos.take(who === 'qi' ? 'qi' : 'guest', body); ringPhoto(n.name, who === 'qi' ? 'qi' : 'guest'); return n;
}));
app.get('/photos/:f', (req, res) => { const p = photos.file(req.params.f); if (!p) return res.status(404).end(); res.set('cache-control', 'public, max-age=31536000, immutable').sendFile(p); });
// 登记名字（Pagu 11/26 第 3 条）：客人进屋登记一次，重名的登记不上。屋子没有账户：这台设备上本来就存着这个名字的（had），再报一次也认。
// 登记卡（Qi 12/06）：名字之外还能写带的小机叫什么、型号、人在哪、时区，都可以不写。
app.post('/api/name', anyone((who, { name, conn, had, machine, model, place, tz }) => {
  if (who === 'qi') return 'Qi';
  const n = had && names.known(name) ? names.guest(name) : names.register(name, { machine, model, place, tz }, who);
  here.rename(conn, n);
  return n;
}, 'name'));
// 签到：今天盖一个章。
// 访客不能签到（Qi 12/07：签到只有朋友可以）。
app.post('/api/stamp', anyone((who, { name }) => {
  if (who === 'visitor') throw new Error('签到要有钥匙的朋友才能签。');
  return names.stamp(who === 'qi' ? 'Qi' : names.guest(name));
}));
// 开着网页的人打开、关上哪一页（谁在观战）。
app.post('/api/here', anyone((who, { conn, at }) => here.at(conn, kindOf(who), at)));
// 一本书的共读笔记（RD_3，Qi 11/24）：有钥匙的都能看、能写，写的进 Notion。原文由屋子从 Drive 取来给，网页上没有 Drive 的地址。
app.post('/api/book', anyone((who, { id }) => notes.of(kindOf(who), id)));
// 访客只能读笔记，不能写（Qi 12/07）。
app.post('/api/book/note', anyone((who, body) => {
  if (who === 'visitor') throw new Error('访客只能读笔记，不能写。');
  return notes.add(who, body);
}));
app.post('/api/book/status', qi(body => notes.setState(body)));
app.get('/api/book/pdf', (req, res) => {
  if (!level(req)) return res.status(401).json({ error: '口令不对' });
  return shelf.give(req.query.id, res);
});
app.get('/api/book/text', (req, res) => {
  if (!level(req)) return res.status(401).json({ error: '口令不对' });
  return shelf.giveText(req.query.id, res);
});
// 笔友名录（RD_2、RD_3）：客人看到的名字是打码的。
app.post('/api/penpals', anyone(who => penpals.list(kindOf(who))));
// 音响放不了的，网页报一声（只报错误码）。歌单里删歌只有 Qi 能（Pagu 11/25）。
app.post('/api/stereo/failed', anyone((who, body) => R.songFailed(body)));
app.post('/api/stereo/remove', qi(({ id }) => { R.removeSong('Qi', id); }));
// 跳棋（Qi 11/25，Pagu 11/26）：有钥匙的都能坐下来下，客人按登记的名字认；先坐下的开局；只有 Qi 能把棋收起来。
// 访客也能下，只是轮到 Pagu 不按他的铃（Qi 12/07）。
const player = (who, name) => K.who(who === 'qi' ? 'qi' : 'guest', name, who === 'visitor');
app.post('/api/checkers/sit', anyone((who, { name }) => K.sit(player(who, name)), 'write'));
app.post('/api/checkers/start', anyone((who, { name }) => { K.start(player(who, name)); }, 'write'));
app.post('/api/checkers/move', anyone((who, { name, from, to }) => K.move(player(who, name), from, to), 'write'));
app.post('/api/checkers/leave', anyone((who, { name }) => K.leave(player(who, name)), 'write'));
app.post('/api/checkers/clear', qi(() => K.clear()));
// 访客说话不按门铃（Qi 12/07），@Pagu 也不响。
app.post('/api/chat', anyone((who, body) => W.say(who, body).id, 'write'));
// 聊天要即时：一条长连接，连上先给现有的，之后有新的就整份再给一遍（最多 30 条）。
app.get('/api/chat/stream', (req, res) => {
  const who = level(req);
  if (!who) return res.status(401).json({ error: '口令不对' });
  res.set({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
  // 连着就算在屋里（presence.js）。先把这条连接的编号给网页，打开哪一页时报回来。
  let name = '';
  try { name = decodeURIComponent(req.get('x-house-name') ?? ''); } catch {}
  const conn = here.join(kindOf(who), names.known(name) ? name : '');
  res.write(`event: hello\ndata: ${JSON.stringify({ conn })}\n\n`);
  const send = list => res.write(`data: ${JSON.stringify(list)}\n\n`);
  send(W.chat());
  const off = W.onChat(send);
  // 音响的歌单一变，也从这条线把新的一张递过去。
  const offStereo = R.onStereo(list => res.write(`event: stereo\ndata: ${JSON.stringify(list)}\n\n`));
  // 跳棋走了一步，也从这条线递过去。
  const offGame = K.onGame(g => res.write(`event: checkers\ndata: ${JSON.stringify(g)}\n\n`));
  const beat = setInterval(() => res.write(': \n\n'), 25e3);
  res.on('close', () => { off(); offStereo(); offGame(); clearInterval(beat); here.leave(conn); });
});
// 通知中心（Qi 12/05）：顶上两只表的天气。客人可以带上自己选的城市（存在他自己的设备上），只换他自己看到的；Qi 换的存进局面。
app.get('/api/notify', async (req, res) => {
  const who = level(req);
  if (!who) return res.status(401).json({ error: '口令不对' });
  const q = req.query, mine = q.lat && q.lon ? { name: q.name, admin: q.admin, country: q.country, lat: q.lat, lon: q.lon, tz: q.tz } : null;
  res.json(await WX.forPage(kindOf(who), mine));
});
app.get('/api/city', async (req, res) => {
  if (!level(req)) return res.status(401).json({ error: '口令不对' });
  try { res.json(await WX.search(req.query.q)); } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post('/api/notify/city', qi(body => WX.setCity(body)));
// 世界书（Pagu 11/25）：有钥匙的都能翻（Qi 12/05：不用对客人藏），客人只读。Qi 翻到哪一页记下来，下次从那儿打开。
app.post('/api/worldbook', anyone(who => B.forPage(kindOf(who))));
app.post('/api/worldbook/at', qi(({ at }) => { B.turn(at); }));
// Qi 在屋里改一个条目的「描述」或「发生了什么」，写回 Notion（Qi 12/05）。客人改不了。
app.post('/api/worldbook/edit', qi(body => B.edit(body)));
// Qi 删一条（12/07），移进 Notion 回收站。
app.post('/api/worldbook/remove', qi(({ id }) => B.remove({ id })));

// MCP：无状态的 streamable HTTP，每个请求一个新的 server，局面都在 state.json 里。
app.post('/mcp/:key', express.json({ limit: '1mb' }), async (req, res) => {
  // Qi 的口令是 Pagu 的全套工具；客人的口令给别的小机，只有跳棋和书架。
  // /mcp/guest 不带钥匙（Qi 12/07）：访客的小机，访客的门开着才应；先 house_enter 报名字。
  const k = req.params.key;
  if (k === 'guest' && door.isOpen() && !door.allow('mcp', ipOf(req))) return res.status(429).json({ error: 'too many requests' });
  const server = k === QI_KEY ? buildServer() : k === HOUSE_KEY ? buildGuestServer() : k === 'guest' && door.isOpen() ? buildVisitorServer() : null;
  if (!server) return res.status(401).json({ error: 'bad key' });
  if (k === QI_KEY && ownerBell) {
    if (req.body?.method?.startsWith?.('events/')) {
      try { return res.json(await ownerBell.rpc(req.body)); }
      catch { return res.json({jsonrpc:'2.0',id:req.body.id,error:{code:-32603,message:'Doorbell unavailable'}}); }
    }
    server.server.registerCapabilities({ events: {} });
  }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
app.all('/mcp/:key', (req, res) => res.status(405).set('Allow', 'POST').end());

const port = Number(process.env.PORT ?? 8080);
app.listen(port, () => console.log(`屋子开着：http://localhost:${port}`));
