/**
 * Atomic admit, run when a plain read says admitting changes the circuit. KEYS[1] = circuit hash. ARGV: now, halfOpenMax.
 * Mirrors InMemoryResilienceStore.admit. Returns {allow(1/0), probe(1/0), status, clean(1/0)}, where
 * `clean` means the circuit was closed with no failures and no open-until mark when this script read
 * it (the store uses it for its client-side success fast path). The hash is read with one HMGET.
 */
export const ADMIT_LUA = `
local h = KEYS[1]
local now = tonumber(ARGV[1])
local max = tonumber(ARGV[2])
local v = redis.call('HMGET', h, 'status', 'openUntil', 'probes', 'failures')
local status = v[1]
if status == false then status = 'closed' end
local openUntil = tonumber(v[2] or '0')
local probes = tonumber(v[3] or '0')

if status == 'open' and now >= openUntil then
  if max > 0 then
    redis.call('HSET', h, 'status', 'half-open', 'probes', 1)
    return {1, 1, 'half-open', 0}
  end
  redis.call('HSET', h, 'status', 'half-open', 'probes', 0)
  return {0, 0, 'half-open', 0}
end

if status == 'closed' then
  local clean = 0
  if tonumber(v[4] or '0') == 0 and openUntil == 0 then clean = 1 end
  return {1, 0, 'closed', clean}
end
if status == 'open' then
  return {0, 0, 'open', 0}
end
if probes < max then
  redis.call('HINCRBY', h, 'probes', 1)
  return {1, 1, 'half-open', 0}
end
return {0, 0, 'half-open', 0}
`;

/**
 * Atomic record. KEYS[1] = circuit hash. ARGV: ok(1/0), probe(1/0), now, threshold, cooldownMs.
 * Mirrors InMemoryResilienceStore.record. Returns the resulting status string. A success on a circuit
 * that is already closed with no failures writes nothing. The hash is read with one HMGET and
 * written with at most one command: the script is atomic, so the values it read are current.
 */
export const RECORD_LUA = `
local h = KEYS[1]
local ok = ARGV[1] == '1'
local probe = ARGV[2] == '1'
local now = tonumber(ARGV[3])
local threshold = tonumber(ARGV[4])
local cooldownMs = tonumber(ARGV[5])

local v = redis.call('HMGET', h, 'status', 'failures', 'openUntil', 'probes')
local status = v[1]
if status == false then status = 'closed' end

local failures = tonumber(v[2] or '0')
local probes = tonumber(v[4] or '0')
local release = probe and probes > 0

if ok then
  local clean = status == 'closed' and failures == 0 and tonumber(v[3] or '0') == 0
  if release then
    redis.call('HSET', h, 'status', 'closed', 'failures', 0, 'openUntil', 0, 'probes', probes - 1)
  elseif not clean then
    redis.call('HSET', h, 'status', 'closed', 'failures', 0, 'openUntil', 0)
  end
  return 'closed'
end

if release then
  redis.call('HSET', h, 'status', 'open', 'openUntil', now + cooldownMs, 'probes', probes - 1)
  return 'open'
end
if probe or status == 'half-open' then
  redis.call('HSET', h, 'status', 'open', 'openUntil', now + cooldownMs)
  return 'open'
end

if failures + 1 >= threshold then
  redis.call('HSET', h, 'status', 'open', 'openUntil', now + cooldownMs, 'failures', failures + 1)
  return 'open'
end
redis.call('HINCRBY', h, 'failures', 1)
return status
`;
