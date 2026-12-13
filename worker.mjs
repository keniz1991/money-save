async function getRingPrice() {
  const feeds = [
    'https://webgia.com/gia-vang/bao-tin-minh-chau/',
    'https://giahomnay.vn/gia-vang/bao-tin-minh-chau'
  ];
  const results = await Promise.allSettled(feeds.map(async (url, index) => {
    const response = await fetch(url, {signal:AbortSignal.timeout(7000)});
    if (!response.ok) throw Error();
    const text = (await response.text()).replace(/<script[\s\S]*?<\/script>/gi,' ')
      .replace(/<style[\s\S]*?<\/style>/gi,' ').replace(/<[^>]+>/g,' ').replace(/&nbsp;|\s+/g,' ').replace(/ +/g,' ');
    if (!/Bảo Tín Minh Châu/i.test(text) || !/đồng *\/ *chỉ/i.test(text) || !/Mua vào Bán ra/i.test(text)) throw Error();
    const stamp = text.match(/Cập nhật lúc:? (\d\d:\d\d)(?::\d\d)? (\d\d)\/(\d\d)\/(\d{4})/i);
    const row = index === 0 ? text.match(/Nhẫn tròn trơn 999\.9 \(24k\) ([\d.]+) ([\d.]+)/i)
      : text.match(/Nhẫn tròn trơn Bảo Tín Minh Châu 999\.9 Mua vào ([\d.]+) Bán ra ([\d.]+)/i);
    if (!row || !stamp) throw Error();
    const rate = Number(row[2].replaceAll('.',''));
    const date = stamp[4] + '-' + stamp[3] + '-' + stamp[2];
    const time = stamp[1];
    const at = Date.parse(date + 'T' + time + ':00+07:00');
    if (!(rate >= 1000000 && rate < 100000000 && at <= Date.now() + 300000 && at > Date.now() - 7*86400000)) throw Error();
    return {rate, date, time, at, source:index === 0 ? 'Webgia' : 'Giá Hôm Nay'};
  }));
  return results.filter(r => r.status === 'fulfilled').map(r => r.value).sort((a,b) => b.at - a.at)[0] || null;
}

const origin = 'https://keniz1991.github.io';
const file = 'https://api.github.com/repos/keniz1991/money-save-data/contents/assets.json';
const utf8 = new TextEncoder();
const headers = {
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json'
};

function reply(status, value = {}) {
  return new Response(JSON.stringify(value), {status, headers});
}

function valid(rows) {
  const categories = ['Tiền mặt', 'Tiết kiệm', 'Đầu tư', 'Khác', 'Nợ'];
  return Array.isArray(rows) && rows.every(row => row && typeof row.name === 'string'
    && row.name.trim() && row.name.length <= 100 && categories.includes(row.cat)
    && Number.isSafeInteger(row.amount) && row.amount >= 0);
}

async function authenticate(env, body) {
  const key = await crypto.subtle.importKey('raw', utf8.encode(env.SESSION_SECRET),
    {name:'HMAC', hash:'SHA-256'}, false, ['sign', 'verify']);
  const identity = JSON.stringify([env.APP_USERNAME, env.APP_PASSWORD]);
  const sign = async value => new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode(value)));
  const verify = (value, signature) => crypto.subtle.verify('HMAC', key, signature, utf8.encode(value));
  if (body.ticket) {
    const [until, signature] = String(body.ticket).split('.');
    if (!/^\d{13}$/.test(until) || Number(until) <= Date.now() || !/^[A-Za-z0-9+/]{43}=$/.test(signature)) return null;
    if (!await verify(identity + ':' + until, Uint8Array.from(atob(signature), c => c.charCodeAt(0)))) return null;
  } else {
    if (body.action !== 'login' || !await verify(identity, await sign(JSON.stringify([body.user, body.password])))) return null;
  }
  const expires = Date.now() + (body.remember && (!body.ticket || Number(body.ticket.split('.')[0]) > Date.now() + 300000) ? 30 * 86400000 : 300000);
  return expires + '.' + btoa(String.fromCharCode(...await sign(identity + ':' + expires)));
}

export default {
  async fetch(request, env) {
    if (request.method === 'GET' && new URL(request.url).pathname === '/ring-price') {
      const price = await getRingPrice();
      return new Response(JSON.stringify(price), {status:price ? 200 : 503, headers:{...headers, 'Cache-Control':'public, max-age=300'}});
    }
    if (new URL(request.url).pathname !== '/wallet') return reply(404);
    if (request.headers.get('Origin') !== origin) return reply(403);
    if (request.method === 'OPTIONS') return new Response(null, {status:204, headers});
    if (request.method !== 'POST' || request.headers.get('Content-Type') !== 'application/json') return reply(405);
    if (!env.GITHUB_TOKEN || !env.APP_USERNAME || !env.APP_PASSWORD || !env.SESSION_SECRET) return reply(503);
    const body = await request.json().catch(() => null);
    if (!body || !['login','read','save','chat'].includes(body.action)) return reply(400);
    try {
      const ticket = await authenticate(env, body);
      if (!ticket) return reply(401);
      if (body.action === 'chat') return await chat(env, body.messages);
      /** @type {RequestInit} */
      const options = {headers:{
        Authorization:'Bearer ' + env.GITHUB_TOKEN,
        'User-Agent':'Money-Save-Worker',
        'Accept':'application/vnd.github+json',
        'Content-Type':'application/json'
      }, redirect:'manual', cache:'no-store'};
      const writing = body.action === 'save';
      if (writing) {
        if (!valid(body.rows) || !/^[a-f0-9]{40}$/.test(body.sha)) return reply(400);
        const bytes = utf8.encode(JSON.stringify(body.rows, null, 2) + '\n');
        if (bytes.length > 65536) return reply(413);
        options.method = 'PUT';
        options.body = JSON.stringify({sha:body.sha, message:'Update wallet assets',
          content:btoa(String.fromCharCode(...bytes))});
      }
      const response = await fetch(file, options);
      if (response.status === 409 || response.status === 422) return reply(409);
      if (!response.ok) {
        const code = [401, 403, 404].includes(response.status) ? 'repository_access' : 'repository_error';
        return reply(502, {code});
      }
      const result = await response.json();
      if (writing) return reply(200, {sha:result.content.sha, ticket});
      const bytes = Uint8Array.from(atob(result.content), c => c.charCodeAt(0));
      const rows = JSON.parse(new TextDecoder().decode(bytes));
      if (!valid(rows)) return reply(502);
      return reply(200, {rows, sha:result.sha, ticket});
    } catch {
      return reply(502);
    }
  }
};

async function chat(env, messages) {
  if (!env.OPENAI_API_KEY) return reply(503,{code:'missing_key'});
  if (!Array.isArray(messages) || !messages.length || messages.length > 7 || messages.length % 2 === 0 ||
      messages.some((m,i)=> !m || m.role !== (i%2 ? 'assistant':'user') ||
        typeof m.content !== 'string' || !m.content.trim() || m.content.length > (i%2 ? 4000:1200))) return reply(400);
  const today = new Date().toLocaleDateString('vi-VN',{timeZone:'Asia/Ho_Chi_Minh'});
  const response = await fetch('https://api.openai.com/v1/responses', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(35000),
    headers:{Authorization:'Bearer '+env.OPENAI_API_KEY,'Content-Type':'application/json'},
    body:JSON.stringify({
      model:'gpt-4.1-mini', store:false, max_output_tokens:900,
      instructions:'Bạn là trợ lý lập kế hoạch tiết kiệm Money Save. Hôm nay tại Việt Nam là '+today+
      '. Trả lời ngắn gọn bằng tiếng Việt, văn bản thuần. Với du lịch, nêu giả định về số người, ngày đi, thời lượng và nơi khởi hành nếu thiếu. Đưa khoảng chi phí VND từng khoản, dự phòng, tổng và mức cần để dành mỗi tháng từ hôm nay đến trước chuyến đi sau khi trừ tiền đã dành nếu biết. Kiểm tra phép cộng. Giá là ước tính, không có dữ liệu trực tiếp. Hỏi thêm để làm rõ. Không yêu cầu mật khẩu hay mã bí mật. Bạn không thể đọc hay thay đổi ví.',
      input:messages.map(({role,content})=>({role,content}))
    })
  });
  if (!response.ok) return reply(response.status===429 ? 429 : 502,{code:response.status===401?'invalid_key':'provider'});
  const result = await response.json();
  const answer = result.output?.filter(m=>m.type==='message').flatMap(m=>m.content)
    .map(c=>c.type==='output_text'?c.text:c.refusal).filter(Boolean).join('\n').trim();
  if (!answer) return reply(502);
  return reply(200,{answer});
}
