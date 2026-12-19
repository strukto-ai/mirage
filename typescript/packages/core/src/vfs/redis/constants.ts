export const DEFAULT_PORT = 6379

export const LOOPBACK: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '::1'])

// How many keys a SCAN or SSCAN looks at per round trip. Redis's own default
// is 10, so a walk of the whole keyspace, which every directory listing is,
// took one round trip per ten keys.
export const SCAN_COUNT = 1000

// Maximum keys in one length pipeline, REST batch or Workers DEL.
export const KEY_BATCH = 500

// The seconds a stage key an atomic write streams to outlives its last block,
// so one a crash left expires.
export const STAGE_TTL = 3600

// The bytes an atomic write gathers before it adds them to its stage: Redis
// copies a growing value on many appends, so a block this size costs one fifth
// of the time 256 KiB blocks do.
export const STAGE_BYTES = 1024 * 1024

// Add a block to a stage's end once its expiry is put off, so a stage that
// expired is never made again without one. KEYS: stage. ARGV: the block, the
// seconds it keeps. Returns 0, with nothing added, once it expired.
export const APPEND_STAGE_SCRIPT = `
if redis.call('EXPIRE', KEYS[1], ARGV[2]) == 0 then return 0 end
redis.call('APPEND', KEYS[1], ARGV[1])
return 1
`

// Name a stage in a file's place: its expiry cleared first, so a refused step
// never leaves a file that expires, then its key renamed over the file's, and
// the file's time set. KEYS: stage, file, modified. ARGV: the time, the bytes
// the writer sent. Returns 0, with nothing changed, once the stage has
// expired, or holds other than those bytes, as one a later block made again
// after it expired does.
export const COMMIT_STAGE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
if redis.call('STRLEN', KEYS[1]) ~= tonumber(ARGV[2]) then return 0 end
redis.call('PERSIST', KEYS[1])
redis.call('RENAME', KEYS[1], KEYS[2])
redis.call('SET', KEYS[3], ARGV[1])
return 1
`

export const TRUNCATE_SCRIPT = `
if ARGV[3] == '1' and redis.call('EXISTS', KEYS[1]) == 0 then
    return 0
end
local length = tonumber(ARGV[1])
local current = redis.call('STRLEN', KEYS[1])
if length == 0 then
    redis.call('SET', KEYS[1], '')
elseif length > current then
    redis.call('SETRANGE', KEYS[1], length - 1, string.char(0))
else
    redis.call('SET', KEYS[1], redis.call('GETRANGE', KEYS[1], 0, length - 1))
end
redis.call('SET', KEYS[2], ARGV[2])
return 1
`

// Each file a batch names, sized before it is read: one that is absent or
// empty, longer than ARGV[1] bytes, or past what is left of ARGV[2] (no bound
// when empty) once the files before it took theirs answers false.
export const READ_FILES_SCRIPT = `
local limit = tonumber(ARGV[1])
local room = tonumber(ARGV[2])
local out = {}
for i, key in ipairs(KEYS) do
    local size = redis.call('STRLEN', key)
    if size > 0 and size <= limit and (room == nil or size <= room) then
        out[i] = redis.call('GET', key)
        if room ~= nil then
            room = room - size
        end
    else
        out[i] = false
    end
end
return out
`

// Each key's length and, only when that is the length ARGV[2 + i] expects,
// a byte range of its value, read in one step so they match. ARGV[1] and
// ARGV[2] are the first and last byte; negative counts from the end.
export const READ_WINDOWS_SCRIPT = `
local first = tonumber(ARGV[1])
local last = tonumber(ARGV[2])
local out = {}
for i, key in ipairs(KEYS) do
    local length = redis.call('STRLEN', key)
    local data = ''
    if length == tonumber(ARGV[2 + i]) then
        data = redis.call('GETRANGE', key, first, last)
    end
    out[i] = {length, data}
end
return out
`
