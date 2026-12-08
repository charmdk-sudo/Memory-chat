export async function onRequestPost({ request, env }) {
  const { userId, message } = await request.json();
  if (!userId || !message) return Response.json({ error: 'bad request' }, { status: 400 });

  // 1) 사용자 메시지 저장
  await env.DB.prepare(
    'INSERT INTO messages (user_id, role, content, created_at) VALUES (?,?,?,?)'
  ).bind(userId, 'user', message, Date.now()).run();

  // 2) 최근 대화 10개 + 장기기억 요약 불러오기
  const { results } = await env.DB.prepare(
    'SELECT role, content FROM messages WHERE user_id=? ORDER BY created_at DESC LIMIT 10'
  ).bind(userId).all();
  const history = results.reverse();

  const profile = await env.DB.prepare(
    'SELECT summary FROM profiles WHERE user_id=?'
  ).bind(userId).first();

  // 3) 프롬프트 구성
  const system = [
    '너는 사용자와의 이전 대화 맥락을 기억하는 도우미다. 한국어로 친절하게 답하라.',
    profile?.summary ? `[지난 대화 요약] ${profile.summary}` : '',
    '아래 최근 대화 흐름을 이어서 자연스럽게 답하라.'
  ].filter(Boolean).join('\n');

  const messages = [{ role: 'system', content: system }, ...history];

  // 4) Workers AI 호출 (바인딩, API 키 불필요)
  const ai = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', { messages });
  const reply = ai.response || '(응답 없음)';

  // 5) 응답 저장
  await env.DB.prepare(
    'INSERT INTO messages (user_id, role, content, created_at) VALUES (?,?,?,?)'
  ).bind(userId, 'assistant', reply, Date.now()).run();

  // 6) 20개 초과 시 오래된 대화 요약 후 정리 (무료 한도 관리)
  const cnt = await env.DB.prepare(
    'SELECT COUNT(*) AS c FROM messages WHERE user_id=?'
  ).bind(userId).first();
  if (cnt.c > 20) await summarizeAndPrune(userId, env);

  return Response.json({ reply });
}

async function summarizeAndPrune(userId, env) {
  const { results } = await env.DB.prepare(
    'SELECT role, content FROM messages WHERE user_id=? ORDER BY created_at ASC LIMIT 20'
  ).bind(userId).all();
  const text = results.map(m => `${m.role}: ${m.content}`).join('\n');

  const ai = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
    messages: [{ role: 'user', content: `다음 대화를 3문장으로 요약해줘:\n${text}` }]
  });

  await env.DB.prepare(
    'INSERT INTO profiles (user_id, summary, updated_at) VALUES (?,?,?) ' +
    'ON CONFLICT(user_id) DO UPDATE SET summary=excluded.summary, updated_at=excluded.updated_at'
  ).bind(userId, ai.response || '', Date.now()).run();

  await env.DB.prepare(
    'DELETE FROM messages WHERE id IN (' +
    'SELECT id FROM messages WHERE user_id=? ORDER BY created_at ASC LIMIT 20)'
  ).bind(userId).run();
}
