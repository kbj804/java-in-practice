-- 중복 확인, 집계, outbox 기록을 한 번에 처리한다. 1 = 집계함, 0 = 이미 집계한 이벤트
-- KEYS: 1 dedup, 2 캠페인 Hash, 3 앱 Hash, 4 캠페인 목록 Set, 5 outbox Stream, 6 전송을 포기한 건수
-- ARGV: 1 캠페인 필드, 2 앱 필드, 3 campaign_id, 4 dedup TTL(초), 5 집계 TTL(초),
--       6 event_id 유무(1/0), 7 외부로 보낼 이벤트(없으면 빈 문자열), 8 outbox 상한
if ARGV[6] == '1' and not redis.call('SET', KEYS[1], 1, 'NX', 'EX', ARGV[4]) then
  return 0
end
if redis.call('HINCRBY', KEYS[2], ARGV[1], 1) == 1 then
  redis.call('EXPIRE', KEYS[2], ARGV[5])
  redis.call('SADD', KEYS[4], ARGV[3])
  redis.call('EXPIRE', KEYS[4], ARGV[5])
end
if redis.call('HINCRBY', KEYS[3], ARGV[2], 1) == 1 then
  redis.call('EXPIRE', KEYS[3], ARGV[5])
end
if ARGV[7] ~= '' then
  if redis.call('XLEN', KEYS[5]) < tonumber(ARGV[8]) then
    redis.call('XADD', KEYS[5], '*', 'e', ARGV[7])
  else
    redis.call('INCR', KEYS[6])
  end
end
return 1
