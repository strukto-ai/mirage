# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import asyncio
import functools
import json
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Coroutine,
    Mapping,
    Sequence,
)
from datetime import datetime, timedelta, timezone
from itertools import batched
from typing import Any, Concatenate, ParamSpec, TypeVar, cast

try:
    from redis.asyncio import Redis
    from redis.asyncio.client import Pipeline
    from redis.exceptions import ResponseError
except ModuleNotFoundError as _err:
    if _err.name != "redis":
        raise
    raise ImportError(
        "RedisIndexCacheStore requires the 'redis' extra. "
        "Install with: pip install mirage-ai[redis]"
    ) from _err

from mirage.cache.file.utils import glob_escape
from mirage.cache.index.config import (
    DirRead,
    DirStamp,
    Evicted,
    IndexDirectory,
    ListResult,
    LookupResult,
    LookupStatus,
    parse_row,
    row_json,
)
from mirage.cache.index.constants import (
    CHILDREN_PREFIX,
    DEFAULT_KEY_PREFIX,
    DROPS_KEPT,
    ENTRY_PREFIX,
    FOLDERS_PREFIX,
    FRESH_PREFIX,
    GENERATION_KEY,
    LISTED_PREFIX,
    PATHS_KEY,
    REGISTRY_PAGE,
    TOMBSTONE_PREFIX,
    TREE_READ_PAGE,
)
from mirage.cache.index.listing_memo import ListingMemo
from mirage.cache.index.store import IndexCacheStore
from mirage.types import FileStat, FileType, JsonValue
from mirage.utils.clock import Clock
from mirage.utils.ids import IdSource, SystemIdSource


def _text(value: str | bytes) -> str:
    return value.decode() if isinstance(value, bytes) else value


_PendingSeed = tuple[
    dict[str, FileStat], dict[str, list[str]], datetime, str | None
]

# The keys and the arguments of one call of a script.
_ScriptCall = tuple[list[str], list[str]]

# What ``listing_reply`` answers of a listing, empty where none is held.
_ListingReply = list[Any]

P = ParamSpec("P")
R = TypeVar("R")


def _counts_listing_write(
    method: Callable[
        Concatenate["RedisIndexCacheStore", P], Coroutine[Any, Any, R]
    ],
) -> Callable[Concatenate["RedisIndexCacheStore", P], Coroutine[Any, Any, R]]:
    @functools.wraps(method)
    async def counted(
        self: "RedisIndexCacheStore", *args: P.args, **kwargs: P.kwargs
    ) -> R:
        try:
            return await method(self, *args, **kwargs)
        finally:
            self._listings.wrote()

    return counted


_REPLACE_ENTRY = """
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1
"""

_PATH_RANGE = """
local function path_range(root)
  root = string.gsub(root, '/+$', '')
  if root == '' then root = '/' end
  local lower = root == '/' and '/' or root .. '/'
  local upper = root == '/' and '0' or root .. '0'
  return root, lower, upper
end
"""

_LISTING_KEYS = (
    _PATH_RANGE
    + """
-- A listing is four keys under its folder's path: a hash of its fields, its
-- children scored in listing order, the children that are folders, and the
-- children added or turned folder since the listing was last buried.
local function listing_keys(prefix, path)
  local base = string.sub(prefix, 1, -11)
  return prefix .. path, base .. 'listed:' .. path,
    base .. 'folders:' .. path, base .. 'fresh:' .. path
end
-- Each part also holds an empty-string sentinel, so a listing Redis evicted
-- only some keys of reads as gone, never as one that lost children.
local function intact(prefix, path)
  local meta, listed, folders, fresh = listing_keys(prefix, path)
  if redis.call('EXISTS', meta) == 0 then return false end
  if redis.call('ZSCORE', listed, '')
      and redis.call('SISMEMBER', folders, '') == 1
      and redis.call('SISMEMBER', fresh, '') == 1 then
    return true
  end
  redis.call('DEL', meta, listed, folders, fresh)
  return false
end
"""
)

_PATH_REGISTRY = (
    _LISTING_KEYS
    + """
local function track(registry, prefixes, paths)
  for _, path in ipairs(paths) do redis.call('ZADD', registry, 0, path) end
end
-- The registry holds its empty-string sentinel once a scan has found every
-- path with a key: a new one may stand in for one Redis evicted. Only what
-- removes or probes a subtree asks, so an index that removes no folder never
-- scans the server.
local function need_registry(registry)
  if not redis.call('ZSCORE', registry, '') then
    error('MIRAGE_INDEX_REGISTRY_MISSING')
  end
end
local function prune(registry, prefixes, path)
  for _, prefix in ipairs(prefixes) do
    if redis.call('EXISTS', prefix .. path) == 1 then return end
  end
  local _, listed, folders, fresh = listing_keys(prefixes[2], path)
  if redis.call('EXISTS', listed, folders, fresh) > 0 then return end
  redis.call('ZREM', registry, path)
end
local function subtree(registry, root)
  local root, lower, upper = path_range(root)
  local paths = redis.call('ZRANGEBYLEX', registry, '[' .. lower, '(' .. upper)
  paths[#paths + 1] = root
  return paths
end
-- Whether a stored row, a FileStat's JSON, is a directory's.
local function is_dir(row)
  return row.type == 'directory'
end
"""
)

_LISTING_HISTORY = (
    _PATH_REGISTRY
    + """
local function drop_listing(prefix, path)
  redis.call('DEL', listing_keys(prefix, path))
end
-- A tombstone scores each child twice its arrival, plus one for a folder,
-- so it keeps the order children were buried in and a folder bit that only
-- ever sets.
local function bury(tomb, path, folder)
  local score = redis.call('ZSCORE', tomb, path)
  if not score then
    redis.call('ZADD', tomb, 2 * redis.call('ZCARD', tomb) + folder, path)
  elseif folder == 1 and tonumber(score) % 2 == 0 then
    redis.call('ZADD', tomb, tonumber(score) + 1, path)
  end
end
-- Bury a listing's children: all of them the first time, then only those
-- added or turned folder since, in listing order. The first burial leaves a
-- sentinel in the tombstone, so one Redis evicted since is buried again
-- whole.
local function bury_listing(prefix, tomb, path)
  if not intact(prefix, path) then return end
  local meta, listed, folders, fresh = listing_keys(prefix, path)
  local children = {}
  if redis.call('HGET', meta, 'buried') == '1'
      and redis.call('ZSCORE', tomb, '') then
    local place = {}
    for _, child in ipairs(redis.call('SMEMBERS', fresh)) do
      local at = child ~= '' and redis.call('ZSCORE', listed, child)
      if at then
        place[child] = tonumber(at)
        children[#children + 1] = child
      end
    end
    table.sort(children, function(a, b) return place[a] < place[b] end)
  else
    children = redis.call('ZRANGE', listed, 1, -1)
  end
  redis.call('DEL', fresh)
  redis.call('SADD', fresh, '')
  for _, child in ipairs(children) do
    bury(tomb, child, redis.call('SISMEMBER', folders, child))
  end
  if #children > 0 and redis.call('HGET', meta, 'buried') ~= '1' then
    redis.call('HSET', meta, 'buried', '1')
    redis.call('ZADD', tomb, '-inf', '')
  elseif #children > 0 and not redis.call('ZSCORE', tomb, '') then
    redis.call('ZADD', tomb, '-inf', '')
  end
end
local function number_children(listed, folders, children, flags)
  for offset = 1, #children, 128 do
    local scored, marked = {}, {}
    for i = offset, math.min(offset + 127, #children) do
      scored[#scored + 1] = i
      scored[#scored + 1] = children[i]
      if flags and flags[i] == 1 then marked[#marked + 1] = children[i] end
    end
    redis.call('ZADD', listed, unpack(scored))
    if #marked > 0 then redis.call('SADD', folders, unpack(marked)) end
  end
end
-- Place a new child before the first one past it in listing order, as a
-- sorted listing keeps it: found by halving when the listing was written
-- sorted, else by walking it. The child takes a score between its
-- neighbours'; scores too close to split are renumbered first.
local function insert_child(listed, path, sorted)
  local last = redis.call('ZCARD', listed) - 1
  local low, high = 1, last + 1
  while sorted and low < high do
    local middle = math.floor((low + high) / 2)
    if redis.call('ZRANGE', listed, middle, middle)[1] > path then
      high = middle
    else
      low = middle + 1
    end
  end
  if not sorted then
    low = last + 1
    local offset = 1
    while offset <= last and low == last + 1 do
      for at, child in ipairs(redis.call('ZRANGE', listed, offset, offset + 255)) do
        if child > path then
          low = offset + at - 1
          break
        end
      end
      offset = offset + 256
    end
  end
  local score
  if last == 0 then
    score = 1
  elseif low == 1 then
    score = tonumber(redis.call('ZRANGE', listed, 1, 1, 'WITHSCORES')[2]) - 1
  elseif low == last + 1 then
    score = tonumber(redis.call('ZRANGE', listed, -1, -1, 'WITHSCORES')[2]) + 1
  else
    local around = redis.call('ZRANGE', listed, low - 1, low, 'WITHSCORES')
    local before, after = tonumber(around[2]), tonumber(around[4])
    score = (before + after) / 2
    if score <= before or score >= after then
      number_children(listed, nil, redis.call('ZRANGE', listed, 1, -1))
      score = low - 0.5
    end
  end
  redis.call('ZADD', listed, score, path)
end
local function write_listing(prefix, path, listing, raw)
  local meta, listed, folders, fresh = listing_keys(prefix, path)
  redis.call('DEL', meta, listed, folders, fresh)
  redis.call('ZADD', listed, '-inf', '')
  redis.call('SADD', folders, '')
  redis.call('SADD', fresh, '')
  local sorted = '1'
  for i = 2, #listing.entries do
    if listing.entries[i - 1] > listing.entries[i] then
      sorted = '0'
      break
    end
  end
  local fields = {
    'expires_at', string.match(raw, '"expires_at"%s*:%s*([%d%.eE%+%-]+)'),
    'generation', listing.generation,
    'partial', listing.partial and '1' or '0',
    'window', listing.window and '1' or '0',
    'sorted', sorted}
  if type(listing.version) == 'string' then
    fields[#fields + 1] = 'version'
    fields[#fields + 1] = listing.version
  end
  redis.call('HSET', meta, unpack(fields))
  number_children(listed, folders, listing.entries, listing.folders)
end
-- A listing's generation is the index's when its fetch began and its
-- folder's. This is it with the folder's next one, nil where the folder has
-- moved on without it. The index's stays, so a listing from before a host's
-- drop is still one from before it.
local function moved_on(generation, directory, replacement)
  local began, held = string.match(generation, '^(.*):([^:]*)$')
  if directory and held == directory then return began .. ':' .. replacement end
  return nil
end
local function publish_listing(
  prefix, path, listing, raw, directory_key, replacement)
  if replacement ~= '' then
    listing.generation = moved_on(listing.generation,
      redis.call('GET', directory_key), replacement) or listing.generation
    redis.call('SET', directory_key, replacement)
  end
  write_listing(prefix, path, listing, raw)
end
-- Which child each of a folder's latest changes was to, so a change to one
-- is not held against another that was on its way: 'at:' numbers the
-- folder's generations, 'child:' the latest change to one. It tells
-- nothing once the folder moves on any other way, or ten seconds on.
local function changed(log, before, after, child)
  if not before or redis.call('HGET', log, 'last') ~= before
      or redis.call('HLEN', log) > 4096 then
    redis.call('DEL', log)
    if before then redis.call('HSET', log, 'at:' .. before, 0) end
  end
  local count = redis.call('HINCRBY', log, 'count', 1)
  redis.call('HSET', log,
    'last', after, 'at:' .. after, count, 'child:' .. child, count)
  redis.call('PEXPIRE', log, 10000)
end
-- Whether the folder changed in no more than its other children since.
local function spared(log, began, now, child)
  local seen = redis.call('HMGET', log,
    'last', 'at:' .. began, 'child:' .. child)
  return seen[1] == now and seen[2]
    and tonumber(seen[3] or 0) <= tonumber(seen[2])
end
local function unsettle(meta)
  redis.call('HSET', meta, 'partial', '1', 'window', '0')
  redis.call('HDEL', meta, 'version')
end
local function remember_directory(prefix, tombstone_prefix, path)
  path = string.gsub(path, '/+$', '')
  if path == '' then return end
  local parent = string.match(path, '^(.*)/[^/]+$')
  if parent == '' then parent = '/' end
  local _, listed, folders = listing_keys(prefix, parent)
  if intact(prefix, parent) and redis.call('ZSCORE', listed, path) then
    redis.call('SADD', folders, path)
  end
  local tomb = tombstone_prefix .. parent
  local score = redis.call('ZSCORE', tomb, path)
  if score and tonumber(score) % 2 == 0 then
    redis.call('ZADD', tomb, tonumber(score) + 1, path)
  end
end
"""
)

_SEED_LISTING = (
    _LISTING_HISTORY
    + """
local listing = cjson.decode(ARGV[1])
for offset = 1, #listing.entries, 128 do
  local keys = {}
  local last = math.min(offset + 127, #listing.entries)
  for i = offset, last do keys[#keys + 1] = ARGV[5] .. listing.entries[i] end
  local rows = redis.call('MGET', unpack(keys))
  for i = offset, last do
    local row = rows[i - offset + 1]
    listing.folders[i] = (listing.folders[i] == 1
      or redis.call('EXISTS', ARGV[2] .. listing.entries[i]) == 1
      or (row ~= false and is_dir(cjson.decode(row)))) and 1 or 0
  end
end
publish_listing(ARGV[2], ARGV[4], listing, ARGV[1], KEYS[2], ARGV[6])
remember_directory(ARGV[2], ARGV[3], ARGV[4])
return 1
"""
)

_PUT_ENTRY = (
    _LISTING_HISTORY
    + """
local old = redis.call('GET', KEYS[1])
if old and cjson.decode(old).type == 'directory'
    and cjson.decode(ARGV[2]).type ~= 'directory' then
  bury(KEYS[2], ARGV[1], 1)
  redis.call('ZADD', KEYS[3], 0, ARGV[3])
end
redis.call('SET', KEYS[1], ARGV[2])
return 1
"""
)

_ADD_ENTRY = (
    _LISTING_HISTORY
    + """
local path = string.sub(KEYS[1], #ARGV[7] + 1)
local meta, listed, folders, fresh_children = listing_keys(ARGV[7], path)
local current = redis.call('GET', KEYS[2])
local directory = redis.call('GET', KEYS[3])
intact(ARGV[7], path)
local fields = redis.call('HMGET', meta,
  'generation', 'expires_at', 'buried', 'sorted')
local kept = fields[1] and moved_on(fields[1], directory, ARGV[6])
local live = false
for _, began in ipairs(cjson.decode(ARGV[8])) do
  live = live or kept == began .. ':' .. ARGV[6]
end
live = live and tonumber(ARGV[5]) < tonumber(fields[2])
local fresh = cjson.decode(ARGV[4])
local changes = KEYS[2] .. '-changes:' .. path
local index, began = string.match(fresh.generation, '^(.*):([^:]*)$')
if not directory or index ~= current or (began ~= directory
    and not spared(changes, began, directory, ARGV[3])) then
  redis.call('SET', KEYS[5], ARGV[6])
  if live then
    if redis.call('ZSCORE', listed, ARGV[3]) then
      bury(KEYS[4], ARGV[3], redis.call('SISMEMBER', folders, ARGV[3]))
      redis.call('ZREM', listed, ARGV[3])
      redis.call('SREM', folders, ARGV[3])
    end
    unsettle(meta)
    redis.call('HSET', meta, 'generation', kept)
    redis.call('SET', KEYS[3], ARGV[6])
    changed(changes, directory, ARGV[6], ARGV[3])
  end
  return 0
end
local old = redis.call('GET', ARGV[1])
redis.call('SET', KEYS[3], ARGV[6])
changed(changes, directory, ARGV[6], ARGV[3])
local folder = cjson.decode(ARGV[2]).type == 'directory' and 1 or 0
local turned = old and cjson.decode(old).type == 'directory' and folder == 0
if turned then bury(KEYS[4], ARGV[3], 1) end
redis.call('SET', ARGV[1], ARGV[2])
if fields[1] then
  if live then
    redis.call('HSET', meta, 'generation', kept)
    if turned then unsettle(meta) end
    local buried = fields[3] == '1'
    if redis.call('ZSCORE', listed, ARGV[3]) then
      local was = redis.call('SISMEMBER', folders, ARGV[3])
      if was == 1 and folder == 0 then
        bury(KEYS[4], ARGV[3], 1)
        unsettle(meta)
        redis.call('SREM', folders, ARGV[3])
      elseif was == 0 and folder == 1 then
        redis.call('SADD', folders, ARGV[3])
        if buried then redis.call('SADD', fresh_children, ARGV[3]) end
      end
      return 0
    end
    insert_child(listed, ARGV[3], fields[4] == '1')
    if folder == 1 then redis.call('SADD', folders, ARGV[3]) end
    if buried then redis.call('SADD', fresh_children, ARGV[3]) end
    return 1
  end
  bury_listing(ARGV[7], KEYS[4], path)
end
fresh.generation = current .. ':' .. ARGV[6]
write_listing(ARGV[7], path, fresh, ARGV[4])
return 1
"""
)

_TRACK_PATHS = (
    _PATH_REGISTRY
    + """
local paths = {}
for i = 5, #ARGV do paths[#paths + 1] = ARGV[i] end
track(KEYS[1], {ARGV[1], ARGV[2], ARGV[3], ARGV[4]}, paths)
return 1
"""
)

_RECOVER_PATHS = """
local rebuilding = string.char(0)
if redis.call('ZSCORE', KEYS[1], '') then return {1, ''} end
if ARGV[2] == 'begin' then
  redis.call('ZADD', KEYS[1], 'NX', ARGV[1], rebuilding)
  return {0, redis.call('ZSCORE', KEYS[1], rebuilding)}
end
if redis.call('ZSCORE', KEYS[1], rebuilding) ~= ARGV[1] then
  return {-1, ''}
end
if ARGV[2] == 'finish' then
  redis.call('ZREM', KEYS[1], rebuilding)
  redis.call('ZADD', KEYS[1], 0, '')
  return {1, ''}
end
for i = 3, #ARGV, 2 do
  if redis.call('EXISTS', ARGV[i]) == 1 then
    redis.call('ZADD', KEYS[1], 0, ARGV[i + 1])
  end
end
return {0, ARGV[1]}
"""

_DELETE_PATHS = (
    _LISTING_HISTORY
    + """
local prefixes = {ARGV[1], ARGV[2], ARGV[3], ARGV[4]}
local removed = cjson.decode(ARGV[5])
local excluded = cjson.decode(ARGV[7])
local root, lower, upper = path_range(ARGV[6])
need_registry(KEYS[1])
local page = tonumber(ARGV[9])
local after = ARGV[8] == '' and '[' .. lower or '(' .. ARGV[8]
local paths = redis.call('ZRANGEBYLEX', KEYS[1], after, '(' .. upper,
  'LIMIT', 0, page)
local cursor = #paths == page and paths[#paths] or ''
if ARGV[8] == '' then paths[#paths + 1] = root end
for _, path in ipairs(paths) do
  local protected = false
  for _, excluded_root in ipairs(excluded) do
    if path == excluded_root
      or string.sub(path, 1, #excluded_root + 1) == excluded_root .. '/' then
      protected = true
      break
    end
  end
  if not protected then
    if ARGV[10] == '1' then bury_listing(ARGV[2], ARGV[3] .. path, path) end
    for _, prefix in ipairs(removed) do
      if prefix == ARGV[2] then
        drop_listing(prefix, path)
      else
        redis.call('DEL', prefix .. path)
      end
    end
    prune(KEYS[1], prefixes, path)
  end
end
return cursor
"""
)

_HOLDS_SUBTREE = (
    _PATH_RANGE
    + """
if not redis.call('ZSCORE', KEYS[1], '') then
  error('MIRAGE_INDEX_REGISTRY_MISSING')
end
local key, lower, upper = path_range(ARGV[2])
local cursor, page = ARGV[3], tonumber(ARGV[4])
if cursor == '' and redis.call('EXISTS', ARGV[1] .. key) == 1 then
  return {1, ''}
end
local after = cursor == '' and '[' .. lower or '(' .. cursor
local paths = redis.call('ZRANGEBYLEX', KEYS[1], after, '(' .. upper,
  'LIMIT', 0, page)
for _, path in ipairs(paths) do
  if redis.call('EXISTS', ARGV[1] .. path) == 1 then return {1, ''} end
end
return {0, #paths == page and paths[#paths] or ''}
"""
)

# How many observed paths the index keeps for the refills in flight; past
# that the oldest is forgotten and a token taken before it is refused.
_OBSERVED_PATHS = 4096
# How many observed paths one script takes, which holds up the server.
_OBSERVED_PAGE = 1024

# The observations a refill in flight is checked against: a hash with the
# epoch, the count of paths observed and the count below which a token is
# refused, and a sorted set of each path observed scored by its number,
# which holds the epoch too, at 0 (a path starts with a slash, an epoch
# never does). Losing either key, as Redis may evict one,
# starts a new epoch that no earlier token carries. A refill token is the
# epoch and the count when its listing was fetched, after the index's
# generation then; the listing is kept unless a path observed below its
# folder since then sits under a child it leaves out, or below a child it
# lists as a file.
_OBSERVATIONS = """
local function observations(state, log, fresh)
  local epoch = redis.call('HGET', state, 'epoch')
  if epoch and redis.call('ZSCORE', log, epoch) then return epoch end
  if not fresh then return nil end
  redis.call('DEL', state, log)
  redis.call('HSET', state, 'epoch', fresh, 'count', 0, 'below', 0)
  redis.call('ZADD', log, 0, fresh)
  return fresh
end
local function refill_holds(generation, token, folder, listing, meta)
  -- One fetched before a host's drop gives way to one fetched after it,
  -- however many drops came since: the index's generations, newest first,
  -- tell which of the two is older. Where they name neither any more, the one
  -- held stays.
  local began = string.match(listing.generation, '^(.*):[^:]*$')
  local held = redis.call('HGET', meta, 'generation') or ''
  local index, directory = string.match(held, '^(.*):([^:]*)$')
  if index and index ~= began and began ~= redis.call('GET', generation)
      and directory == redis.call('GET', generation .. ':' .. folder) then
    local newer = false
    for _, drop in ipairs(redis.call('LRANGE', generation .. '-drops', 0, -1)) do
      newer = drop == began
      if newer or drop == index then break end
    end
    if not newer then return false end
  end
  local state, log = generation .. '-observations', generation .. '-observed'
  local epoch, count = string.match(token, '^(.*):(%d+)$')
  if not epoch or observations(state, log, nil) ~= epoch then return false end
  count = tonumber(count)
  local held = redis.call('HMGET', state, 'count', 'below')
  if count > tonumber(held[1]) or count < tonumber(held[2]) then return false end
  local base = folder == '/' and '/' or folder .. '/'
  local wanted, left = {}, 0
  for _, path in ipairs(redis.call('ZRANGEBYSCORE', log, '(' .. count, '+inf')) do
    if #path > #base and string.sub(path, 1, #base) == base then
      local slash = string.find(path, '/', #base + 1, true)
      local child = slash and string.sub(path, 1, slash - 1) or path
      if wanted[child] == nil then left = left + 1 end
      wanted[child] = wanted[child] or slash ~= nil
    end
  end
  for i, child in ipairs(listing.entries) do
    if left == 0 then return true end
    local deeper = wanted[child]
    if deeper ~= nil then
      if deeper and listing.folders[i] ~= 1 then return false end
      wanted[child] = nil
      left = left - 1
    end
  end
  return left == 0
end
"""

_REFILL_TOKEN = (
    _OBSERVATIONS
    + """
local epoch = observations(KEYS[1], KEYS[2], ARGV[1])
redis.call('SET', KEYS[3], ARGV[2], 'NX')
return redis.call('GET', KEYS[3]) .. ' ' .. epoch .. ':'
  .. redis.call('HGET', KEYS[1], 'count')
"""
)

_DELETE_ENTRY = (
    _LISTING_HISTORY
    + """
local prefixes = {ARGV[1], ARGV[2], ARGV[3], ARGV[4]}
local path = string.sub(KEYS[2], #ARGV[2] + 1)
track(KEYS[1], prefixes, {path})
local directory = redis.call('GET', KEYS[4])
local old = redis.call('GET', KEYS[5])
if (old and is_dir(cjson.decode(old)))
  or redis.call('EXISTS', ARGV[2] .. ARGV[5]) == 1 then
  bury(KEYS[3], ARGV[5], 1)
end
local meta, listed, folders = listing_keys(ARGV[2], path)
if intact(ARGV[2], path) then
  local kept = moved_on(
    redis.call('HGET', meta, 'generation'), directory, ARGV[6])
  bury_listing(ARGV[2], KEYS[3], path)
  redis.call('ZREM', listed, ARGV[5])
  redis.call('SREM', folders, ARGV[5])
  if kept then redis.call('HSET', meta, 'generation', kept) end
  unsettle(meta)
end
redis.call('SET', KEYS[4], ARGV[6])
changed(string.sub(ARGV[4], 1, -2) .. '-changes:' .. path,
  directory, ARGV[6], ARGV[5])
redis.call('DEL', KEYS[5])
prune(KEYS[1], prefixes, ARGV[5])
"""
)

# A new generation for the index, answering the one it had.
_RENEW_INDEX = """
local before = redis.call('GET', KEYS[1])
redis.call('SET', KEYS[1], ARGV[1])
local drops = KEYS[1] .. '-drops'
redis.call('LPUSH', drops, ARGV[1])
redis.call('LTRIM', drops, 0, tonumber(ARGV[2]) - 1)
return before or ''
"""

_WRITE_LISTING = (
    _LISTING_HISTORY
    + _OBSERVATIONS
    + """
local next = cjson.decode(ARGV[1])
local path = string.sub(KEYS[1], #ARGV[3] + 1)
if ARGV[8] ~= '' and not refill_holds(
    KEYS[4], ARGV[8], path, next, KEYS[1]) then
  return nil
end
track(KEYS[3], {ARGV[2], ARGV[3], ARGV[4], ARGV[5]}, {path})
if next.partial then
  bury_listing(ARGV[3], KEYS[2], path)
else
  redis.call('DEL', KEYS[2])
end
for i = 10, #ARGV, 2 do
  if next.partial then
    local old = redis.call('GET', ARGV[2] .. ARGV[i])
    if (old and is_dir(cjson.decode(old)))
      or redis.call('EXISTS', ARGV[3] .. ARGV[i]) == 1 then
      bury(KEYS[2], ARGV[i], 1)
    end
  end
  redis.call('SET', ARGV[2] .. ARGV[i], ARGV[i + 1])
  redis.call('ZADD', KEYS[3], 0, ARGV[i])
end
publish_listing(ARGV[3], path, next, ARGV[1], KEYS[5], ARGV[7])
remember_directory(ARGV[3], ARGV[4], path)
return 1
"""
)

_SWAP_LISTING = (
    _LISTING_HISTORY
    + _OBSERVATIONS
    + """
local fetched = cjson.decode(ARGV[1])
if ARGV[8] ~= '' and not refill_holds(
    KEYS[4], ARGV[8], string.sub(KEYS[1], #ARGV[3] + 1), fetched,
    KEYS[1]) then
  return nil
end
-- Whether the folder holds a live listing this write gives way to: a
-- complete one of a generation the writer is served, unless it is the one
-- the writer may not serve.
local function gives_way(prefix, path, index, held)
  if not intact(prefix, path) then return false end
  local fields = redis.call('HMGET', listing_keys(prefix, path),
    'generation', 'expires_at', 'partial')
  if fields[1] == held.refused or fields[3] == '1'
      or held.now >= tonumber(fields[2]) then
    return false
  end
  local began, directory = string.match(fields[1], '^(.*):([^:]*)$')
  if directory ~= redis.call('GET', index .. ':' .. path) then
    return false
  end
  if began == redis.call('GET', index) then return true end
  for _, served in ipairs(held.served) do
    if began == served then return true end
  end
  return false
end
local prefixes = {ARGV[2], ARGV[3], ARGV[4], ARGV[5]}
local path = string.sub(KEYS[1], #ARGV[3] + 1)
if ARGV[9] ~= ''
    and gives_way(ARGV[3], path, KEYS[4], cjson.decode(ARGV[9])) then
  return 0
end
track(KEYS[3], prefixes, {path})
local _, listed, folders = listing_keys(ARGV[3], path)
local listing = intact(ARGV[3], path) and redis.call('ZRANGE', listed, 1, -1) or {}
local tomb = redis.call('ZRANGE', KEYS[2], 0, -1, 'WITHSCORES')
local excluded = cjson.decode(ARGV[6])
local function protected(child)
  for _, prefix in ipairs(excluded) do
    if child == prefix or string.sub(child, 1, #prefix + 1) == prefix .. '/' then
      return true
    end
  end
  return false
end
local named = {}
for i = 10, #ARGV, 2 do
  named[ARGV[i]] = is_dir(cjson.decode(ARGV[i + 1]))
end
local seen, gone, flags = {}, {}, {}
local function judge(child, buried)
  if seen[child] or protected(child) then
    return
  end
  local row = redis.call('GET', ARGV[2] .. child)
  local folder = buried or redis.call('EXISTS', ARGV[3] .. child) == 1
    or (row ~= false and is_dir(cjson.decode(row)))
  if named[child] ~= nil and not (folder and not named[child]) then
    return
  end
  seen[child] = true
  gone[#gone + 1] = child
  flags[#flags + 1] = folder and 1 or 0
end
local buried = {}
for i = 1, #tomb, 2 do
  if tomb[i] ~= '' then
    buried[tomb[i]] = tonumber(tomb[i + 1]) % 2 == 1
  end
end
for _, child in ipairs(listing) do
  judge(child, buried[child] == true
    or redis.call('SISMEMBER', folders, child) == 1)
end
for i = 1, #tomb, 2 do
  if tomb[i] ~= '' then judge(tomb[i], buried[tomb[i]]) end
end
for i = 10, #ARGV, 2 do judge(ARGV[i], false) end
local roots = {}
for i, child in ipairs(gone) do
  if flags[i] == 1 then roots[#roots + 1] = child end
end
if #roots > 0 then need_registry(KEYS[3]) end
redis.call('DEL', KEYS[2])
for _, child in ipairs(gone) do
  redis.call('DEL', ARGV[2] .. child)
  prune(KEYS[3], prefixes, child)
end
local function remove(child)
  if protected(child) then return end
  for _, prefix in ipairs(prefixes) do
    redis.call('DEL', prefix .. child)
  end
  drop_listing(ARGV[3], child)
  redis.call('ZREM', KEYS[3], child)
end
for _, root in ipairs(roots) do
  for _, child in ipairs(subtree(KEYS[3], root)) do remove(child) end
end
for i = 10, #ARGV, 2 do
  redis.call('SET', ARGV[2] .. ARGV[i], ARGV[i + 1])
  redis.call('ZADD', KEYS[3], 0, ARGV[i])
end
publish_listing(
  ARGV[3], path, fetched, ARGV[1], KEYS[5], ARGV[7])
remember_directory(ARGV[3], ARGV[4], path)
return {gone, flags}
"""
)

_BURY_LISTING = (
    _LISTING_HISTORY
    + """
local prefixes = {ARGV[1], ARGV[2], ARGV[3], ARGV[4]}
local path = string.sub(KEYS[1], #ARGV[2] + 1)
track(KEYS[4], prefixes, {path})
local _, listed, folders = listing_keys(ARGV[2], path)
local children = intact(ARGV[2], path) and redis.call('ZRANGE', listed, 1, -1) or {}
for _, child in ipairs(children) do
  local row = redis.call('GET', ARGV[1] .. child)
  local folder = redis.call('SISMEMBER', folders, child) == 1
    or redis.call('EXISTS', ARGV[2] .. child) == 1
    or (row ~= false and is_dir(cjson.decode(row)))
  bury(KEYS[2], child, folder and 1 or 0)
  redis.call('DEL', ARGV[1] .. child)
  prune(KEYS[4], prefixes, child)
end
drop_listing(ARGV[2], path)
redis.call('DEL', KEYS[3])
prune(KEYS[4], prefixes, path)
"""
)

_LISTING_REPLY = (
    _LISTING_KEYS
    + """
-- What a host is told of a listing, nothing where none is held: its fields,
-- the index's generation and the folder's now, and its children, or the one
-- it asked about.
local function listing_reply(prefix, path, index, directory, child)
  if not intact(prefix, path) then return {} end
  local meta, listed = listing_keys(prefix, path)
  local fields = redis.call('HMGET', meta,
    'generation', 'expires_at', 'partial', 'version', 'window')
  local children
  if child then
    children = redis.call('ZSCORE', listed, child) and {child} or {}
  else
    children = redis.call('ZRANGE', listed, 1, -1)
  end
  return {fields[1], fields[2], fields[3], fields[4], fields[5],
    redis.call('GET', index), redis.call('GET', directory), children}
end
"""
)

_READ_LISTING = (
    _LISTING_REPLY
    + """
return listing_reply(ARGV[1], ARGV[2], KEYS[1], KEYS[2], ARGV[3])
"""
)

# The listings a walk opens next, each with its rows, until the page is spent.
# The walk opens the last folder first and then the folders in it, and so does
# this. Which children are folders only steers what is read ahead: the host
# walks by each row's own type. A first folder larger than the page sends its
# listing alone.
_READ_TREE = (
    _LISTING_REPLY
    + """
local prefix, rows_prefix, left = ARGV[1], ARGV[2], tonumber(ARGV[3])
local nested = {}
for _, path in ipairs(cjson.decode(ARGV[4])) do nested[path] = true end
local pending, read = {}, {}
for i = 5, #ARGV do pending[#pending + 1] = ARGV[i] end
while #pending > 0 and left > 0 do
  local path = table.remove(pending)
  local _, listed, folders = listing_keys(prefix, path)
  left = left - redis.call('ZCARD', listed)
  if left < 0 and #read > 0 then break end
  local listing = listing_reply(
    prefix, path, KEYS[1], KEYS[1] .. ':' .. path)
  local children = listing[8]
  if not children or left < 0 then
    read[#read + 1] = {path, listing}
    break
  end
  local rows = {}
  for offset = 1, #children, 128 do
    local keys = {}
    for i = offset, math.min(offset + 127, #children) do
      keys[#keys + 1] = rows_prefix .. children[i]
    end
    for _, row in ipairs(redis.call('MGET', unpack(keys))) do
      rows[#rows + 1] = row
    end
  end
  read[#read + 1] = {path, listing, rows}
  local below = {}
  for _, child in ipairs(redis.call('SMEMBERS', folders)) do
    below[child] = not nested[child]
  end
  for _, child in ipairs(children) do
    if below[child] then pending[#pending + 1] = child end
  end
end
return read
"""
)

_INVALIDATE_MISSING = (
    _LISTING_KEYS
    + _OBSERVATIONS
    + """
local changed = false
observations(KEYS[2], KEYS[4], ARGV[3])
for i = 4, #ARGV do
  local path = ARGV[i]
  redis.call('ZADD', KEYS[4], redis.call('HINCRBY', KEYS[2], 'count', 1), path)
  local folder = string.match(path, '^(.*)/[^/]+$')
  if folder == '' then folder = '/' end
  local meta, listed = listing_keys(KEYS[1], folder)
  if intact(KEYS[1], folder) then
    local fields = redis.call('HMGET', meta,
      'generation', 'expires_at', 'partial', 'window')
    local directory = redis.call('GET', KEYS[3] .. folder)
    if directory
        and string.match(fields[1], '[^:]*$') == directory
        and tonumber(fields[2]) > tonumber(ARGV[1])
        and fields[3] ~= '1' and fields[4] ~= '1'
        and not redis.call('ZSCORE', listed, path) then
      redis.call('HSET', meta, 'expires_at', '0')
      redis.call('HDEL', meta, 'version')
      changed = true
    end
  end
end
local extra = redis.call('ZCARD', KEYS[4]) - 1 - tonumber(ARGV[2])
if extra > 0 then
  local last = redis.call('ZRANGE', KEYS[4], extra, extra, 'WITHSCORES')
  redis.call('ZREMRANGEBYRANK', KEYS[4], 1, extra)
  redis.call('HSET', KEYS[2], 'below', last[2])
end
return changed and 1 or 0
"""
)


class RedisIndexCacheStore(IndexCacheStore):
    """Redis-backed index cache for remote VFS metadata.

    Stores index rows as JSON strings and each listing, empty ones
    included, as keyed structures a write changes one child of.
    Like RAM, stale records remain until explicitly cleared or invalidated by
    path, so expiry is distinguishable from absence. Redis eviction may still
    remove records; size limits belong to the server, not this store.
    Complete-list replacement and its subtree eviction are atomic. A path
    registry limits eviction to the removed subtrees. A missing registry is
    rebuilt in client-side scan batches; prefix invalidation also yields
    between batches.

    Multiple stores can share one Redis server by using distinct key_prefix
    values (e.g. "gdrive:", "s3:"). The full key layout is::

        {key_prefix}mirage:idx:entry:{vfs_path} -> row JSON
        {key_prefix}mirage:idx:directory:{vfs_path} -> listing fields hash
        {key_prefix}mirage:idx:listed:{vfs_path} -> children, scored in order
        {key_prefix}mirage:idx:folders:{vfs_path} -> children that are folders
        {key_prefix}mirage:idx:fresh:{vfs_path} -> children since the last bury
        {key_prefix}mirage:idx:tombstone:{vfs_path} -> buried children, scored

    Args:
        ttl (float): Default time-to-live in seconds for directory listings.
        url (str): Redis connection URL, used when *client* is not provided.
        client (Redis | None): Pre-existing async Redis client. When given,
            the store will not close it on ``close()``.
        key_prefix (str): Namespace prefix prepended to every Redis key,
            allowing multiple stores to coexist on the same server.
        clock (Clock | None): the clock listing expiries are stamped and
            compared on; None means the system clock.
        ids (IdSource | None): where generation and lease tokens are
            drawn; None means the system source. The tokens only fence
            clients of one server apart, so a seeded source, which mints
            the same tokens on every run, needs a server that is itself
            part of the replayed run.
    """

    read_ahead = TREE_READ_PAGE

    def __init__(
        self,
        ttl: float = 600,
        url: str = "redis://localhost:6379/0",
        client: Redis | None = None,
        key_prefix: str = DEFAULT_KEY_PREFIX,
        clock: Clock | None = None,
        ids: IdSource | None = None,
    ) -> None:
        super().__init__(clock)
        self._ids: IdSource = ids if ids is not None else SystemIdSource()
        self._ttl = ttl
        self._client = (
            client
            if client is not None
            else Redis.from_url(url, decode_responses=True)
        )
        self._owns_client = client is None
        self._pending_seeds: list[_PendingSeed] = []
        self._seed_lock = asyncio.Lock()
        self._generation_tasks: dict[str, asyncio.Task[str]] = {}
        p = key_prefix or ""
        self._key_prefix = p
        self._entry_prefix = f"{p}{ENTRY_PREFIX}"
        self._children_prefix = f"{p}{CHILDREN_PREFIX}"
        self._tombstone_prefix = f"{p}{TOMBSTONE_PREFIX}"
        self._generation_key = f"{p}{GENERATION_KEY}"
        self._paths_key = f"{p}{PATHS_KEY}"
        self._directory_generation_prefix = f"{self._generation_key}:"
        self._listings = ListingMemo(p, self.clock)

    def _entry_key(self, vfs_path: str) -> str:
        return f"{self._entry_prefix}{vfs_path}"

    def _children_key(self, vfs_path: str) -> str:
        return f"{self._children_prefix}{vfs_path}"

    def _track_paths(self, pipe: Pipeline, paths: list[str]) -> None:
        pipe.eval(
            _TRACK_PATHS,
            1,
            self._paths_key,
            self._entry_prefix,
            self._children_prefix,
            self._tombstone_prefix,
            self._directory_generation_prefix,
            *paths,
        )

    async def _recover_paths(self) -> None:
        prefixes = (
            self._entry_prefix,
            self._children_prefix,
            self._tombstone_prefix,
            self._directory_generation_prefix,
            f"{self._key_prefix}{LISTED_PREFIX}",
            f"{self._key_prefix}{FOLDERS_PREFIX}",
            f"{self._key_prefix}{FRESH_PREFIX}",
        )
        for _ in range(3):
            candidate = str(int(self._ids.uuid7().replace("-", "")[-12:], 16))
            status, raw_token = await cast(
                Awaitable[tuple[int, str | bytes]],
                self._client.eval(
                    _RECOVER_PATHS, 1, self._paths_key, candidate, "begin"
                ),
            )
            if status == 1:
                return
            token = _text(raw_token)
            cursor = 0
            while True:
                cursor, keys = await self._client.scan(
                    cursor,
                    match=f"{glob_escape(self._key_prefix)}mirage:idx:*",
                    count=128,
                )
                rows: list[str] = []
                for raw in keys:
                    key = _text(raw)
                    for prefix in prefixes:
                        if key.startswith(prefix):
                            rows.extend((key, key[len(prefix) :]))
                            break
                for start in range(0, len(rows), 256):
                    status, _ = await cast(
                        Awaitable[tuple[int, str | bytes]],
                        self._client.eval(
                            _RECOVER_PATHS,
                            1,
                            self._paths_key,
                            token,
                            "batch",
                            *rows[start : start + 256],
                        ),
                    )
                    if status != 0:
                        break
                if status != 0 or cursor == 0:
                    break
            if status == 1:
                return
            if status == -1:
                continue
            status, _ = await cast(
                Awaitable[tuple[int, str | bytes]],
                self._client.eval(
                    _RECOVER_PATHS, 1, self._paths_key, token, "finish"
                ),
            )
            if status == 1:
                return
        raise RuntimeError(
            "Redis repeatedly evicted the index path registry during recovery"
        )

    async def _eval_complete(
        self, script: str, keys: list[str], args: list[str]
    ) -> (
        str
        | bytes
        | int
        | tuple[list[str | bytes], list[int]]
        | tuple[int, str | bytes]
    ):
        for attempt in range(3):
            try:
                return await cast(
                    Awaitable[
                        str
                        | bytes
                        | int
                        | tuple[list[str | bytes], list[int]]
                        | tuple[int, str | bytes]
                    ],
                    self._client.eval(script, len(keys), *keys, *args),
                )
            except ResponseError as error:
                if (
                    "MIRAGE_INDEX_REGISTRY_MISSING" not in str(error)
                    or attempt == 2
                ):
                    raise
                await self._recover_paths()
        raise RuntimeError("Redis index path registry recovery failed")

    async def _eval_each(
        self, script: str, calls: list[_ScriptCall]
    ) -> AsyncIterator[tuple[int, Any]]:
        """Run a script once for each call, all in one round trip, each a
        call of its own so none holds the server for the others, and yield
        each call's place and answer. One that fails answers its error, since
        the others have been run. One that needs the path registry scanned
        goes again through ``_eval_complete``, whose one scan serves the
        rest, and comes last: a caller cancelled meanwhile has the others.

        Args:
            script (str): the script.
            calls (list[_ScriptCall]): each call's keys and arguments.
        """
        pipe = self._client.pipeline(transaction=False)
        for keys, args in calls:
            pipe.eval(script, len(keys), *keys, *args)
        unscanned: list[int] = []
        for i, answer in enumerate(await pipe.execute(raise_on_error=False)):
            if isinstance(
                answer, ResponseError
            ) and "MIRAGE_INDEX_REGISTRY_MISSING" in str(answer):
                unscanned.append(i)
            else:
                yield i, answer
        for i in unscanned:
            try:
                answer = await self._eval_complete(script, *calls[i])
            except Exception as error:
                answer = error
            yield i, answer

    def seed(
        self,
        entries: dict[str, FileStat],
        children: dict[str, list[str]],
        expires_at: datetime,
        *,
        version: str | None = None,
    ) -> None:
        self._pending_seeds.append(
            (
                dict(entries),
                {path: list(keys) for path, keys in children.items()},
                expires_at,
                version,
            )
        )
        self._listings.wrote()

    async def _generation(self, key: str) -> str:
        task = self._generation_tasks.get(key)
        if task is None or task.done():

            async def initialize() -> str:
                current = await self._client.get(key)
                if current is not None:
                    return _text(current)
                generation = self._ids.uuid7()
                if not key.startswith(self._directory_generation_prefix):
                    await self._client.set(key, generation, nx=True)
                else:
                    pipe = self._client.pipeline()
                    self._track_paths(
                        pipe,
                        [key.removeprefix(self._directory_generation_prefix)],
                    )
                    pipe.set(key, generation, nx=True)
                    await pipe.execute()
                # Never adopt a later token: a concurrent invalidation may
                # have replaced it. Losing safely costs one extra refill.
                return generation

            def finished(completed: asyncio.Task[str]) -> None:
                if self._generation_tasks.get(key) is completed:
                    self._generation_tasks.pop(key, None)
                # Retrieve failures even if every waiter was cancelled.
                if not completed.cancelled():
                    completed.exception()

            task = asyncio.create_task(initialize())
            self._generation_tasks[key] = task
            task.add_done_callback(finished)
        # Parallel directory writes in one store share token initialization;
        # cancellation of one waiter must not cancel the others.
        return await asyncio.shield(task)

    async def _directory_generations(self, paths: list[str]) -> dict[str, str]:
        if not paths:
            return {}
        return await self._begin_generations(
            paths, await self._client.mget(self._directory_keys(paths))
        )

    def _directory_keys(self, paths: list[str]) -> list[str]:
        return [f"{self._directory_generation_prefix}{path}" for path in paths]

    async def _begin_generations(
        self, paths: list[str], current: list[str | bytes | None]
    ) -> dict[str, str]:
        """Each folder's generation, begun where it had none.

        Args:
            paths (list[str]): the folders.
            current (list[str | bytes | None]): their generations as read.
        """
        generations = {
            path: _text(token)
            for path, token in zip(paths, current)
            if token is not None
        }
        missing = {
            path: self._ids.uuid7()
            for path in paths
            if path not in generations
        }
        if missing:
            pipe = self._client.pipeline()
            self._track_paths(pipe, list(missing))
            for path, token in missing.items():
                pipe.set(
                    f"{self._directory_generation_prefix}{path}",
                    token,
                    nx=True,
                )
            await pipe.execute()
            generations.update(missing)
        # Keep observed or attempted tokens, including failed NX attempts:
        # rereading could adopt a token created after an invalidation.
        return generations

    async def _flush_seed(self) -> None:
        async with self._seed_lock:
            while self._pending_seeds:
                pending = list(self._pending_seeds)
                generation = await self._generation(self._generation_key)
                last_seed = {
                    path: number
                    for number, (_, children, _, _) in enumerate(pending)
                    for path in children
                }
                directory_generations = await self._directory_generations(
                    list(last_seed)
                )
                rows = {
                    path: entry
                    for entries, _, _, _ in pending
                    for path, entry in entries.items()
                }
                pipe = self._client.pipeline()
                self._track_paths(
                    pipe,
                    [
                        path
                        for entries, children, _, _ in pending
                        for path in set(entries) | set(children)
                    ],
                )
                for number, (
                    entries,
                    children,
                    expires_at,
                    version,
                ) in enumerate(pending):
                    for vfs_path, entry in entries.items():
                        pipe.set(self._entry_key(vfs_path), row_json(entry))
                    for vfs_path, child_keys in children.items():
                        listing = IndexDirectory(
                            entries=child_keys,
                            folders=[
                                int(
                                    key in last_seed
                                    or (
                                        key in rows
                                        and rows[key].type
                                        is FileType.DIRECTORY
                                    )
                                )
                                for key in child_keys
                            ],
                            expires_at=expires_at.timestamp(),
                            generation=f"{generation}:{directory_generations[vfs_path]}",
                            version=version,
                        )
                        pipe.eval(
                            _SEED_LISTING,
                            2,
                            self._children_key(vfs_path),
                            f"{self._directory_generation_prefix}{vfs_path}",
                            listing.model_dump_json(),
                            self._children_prefix,
                            self._tombstone_prefix,
                            vfs_path,
                            self._entry_prefix,
                            self._ids.uuid7()
                            if last_seed[vfs_path] == number
                            else "",
                        )
                try:
                    await pipe.execute()
                finally:
                    self._listings.wrote()
                del self._pending_seeds[: len(pending)]

    @property
    def ttl(self) -> float:
        return self._ttl

    async def get(self, vfs_path: str) -> LookupResult:
        await self._flush_seed()
        cached = await self._listings.row(vfs_path, self.get_many)
        if cached is not None:
            return LookupResult(entry=cached)
        raw = await self._client.get(self._entry_key(vfs_path))
        if raw is None:
            return LookupResult(status=LookupStatus.NOT_FOUND)
        return LookupResult(entry=parse_row(raw))

    async def get_many(self, vfs_paths: Sequence[str]) -> dict[str, FileStat]:
        paths = list(dict.fromkeys(vfs_paths))
        if not paths:
            return {}
        await self._flush_seed()
        rows = await self._client.mget(
            [self._entry_key(path) for path in paths]
        )
        return {
            path: parse_row(raw)
            for path, raw in zip(paths, rows, strict=True)
            if raw is not None
        }

    async def put(self, vfs_path: str, entry: FileStat) -> None:
        await self._flush_seed()
        pipe = self._client.pipeline()
        self._track_paths(pipe, [vfs_path])
        folder = vfs_path.rsplit("/", 1)[0] or "/"
        pipe.eval(
            _PUT_ENTRY,
            3,
            self._entry_key(vfs_path),
            self._tombstone_prefix + folder,
            self._paths_key,
            vfs_path,
            row_json(entry),
            folder,
        )
        try:
            await pipe.execute()
        finally:
            self._listings.row_wrote(vfs_path)

    @_counts_listing_write
    async def add_entry(
        self,
        vfs_path: str,
        entry: FileStat,
        expired_at: datetime | None = None,
    ) -> None:
        await self._flush_seed()
        folder = vfs_path.rsplit("/", 1)[0] or "/"
        now = datetime.fromtimestamp(self.clock.now(), timezone.utc)
        lifetime = now + timedelta(seconds=self._ttl)
        generation = await self._generation(self._generation_key)
        directory_generation = await self._generation(
            f"{self._directory_generation_prefix}{folder}"
        )
        fresh = IndexDirectory(
            entries=[vfs_path],
            folders=[int(entry.type is FileType.DIRECTORY)],
            expires_at=(
                lifetime if expired_at is None else min(lifetime, expired_at)
            ).timestamp(),
            generation=f"{generation}:{directory_generation}",
            partial=True,
        )
        pipe = self._client.pipeline()
        self._track_paths(pipe, [folder, vfs_path])
        pipe.eval(
            _ADD_ENTRY,
            5,
            self._children_key(folder),
            self._generation_key,
            f"{self._directory_generation_prefix}{folder}",
            self._tombstone_prefix + folder,
            f"{self._directory_generation_prefix}{vfs_path}",
            self._entry_key(vfs_path),
            row_json(entry),
            vfs_path,
            fresh.model_dump_json(),
            str(now.timestamp()),
            self._ids.uuid7(),
            self._children_prefix,
            json.dumps(self._listings.served(generation)),
        )
        await pipe.execute()

    async def replace_if_unchanged(
        self, vfs_path: str, predecessor: str, entry: FileStat
    ) -> bool:
        await self._flush_seed()
        key = self._entry_key(vfs_path)
        raw = await self._client.get(key)
        if raw is None or parse_row(raw) != parse_row(predecessor):
            return False
        try:
            result = await cast(
                Awaitable[int],
                self._client.eval(
                    _REPLACE_ENTRY, 1, key, raw, row_json(entry)
                ),
            )
            return result == 1
        finally:
            self._listings.row_wrote(vfs_path)

    async def list_dir(
        self, vfs_path: str, child: str | None = None
    ) -> ListResult:
        """A folder's listing, read from Redis at most once per command.

        Inside a shell command, a later call for the same folder is
        answered from this process's memory while no listing write to
        this key prefix has finished in this process since the read
        began, the read is under LISTING_TRUST_WINDOW seconds old, and
        the listing has not reached its own expiry. A write by another
        process is therefore seen within that window, and by every new
        command at its first read. Outside a command every call reads
        Redis. A lookup of one child reads only that child, unless the
        command looked one up in this folder before.

        Args:
            vfs_path (str): the listed folder's key.
            child (str | None): the key to narrow the entries to.
        """
        return await self._listings.read(
            vfs_path,
            lambda: self._read_listing(vfs_path),
            child,
            None
            if child is None
            else lambda: self._read_listing(vfs_path, child),
        )

    async def _read_listing(
        self, vfs_path: str, child: str | None = None
    ) -> tuple[ListResult, float | None]:
        await self._flush_seed()
        reply = await cast(
            Awaitable[list[Any]],
            self._client.eval(
                _READ_LISTING,
                2,
                self._generation_key,
                f"{self._directory_generation_prefix}{vfs_path}",
                self._children_prefix,
                vfs_path,
                *(() if child is None else (child,)),
            ),
        )
        return self._parse_listing(reply)

    def _parse_listing(
        self, reply: _ListingReply
    ) -> tuple[ListResult, float | None]:
        """A listing as Redis told of it, with its expiry, None where it is
        not live.

        Args:
            reply (_ListingReply): what ``listing_reply`` answered.
        """
        if not reply:
            return ListResult(status=LookupStatus.NOT_FOUND), None
        (
            generation,
            deadline,
            partial,
            version,
            window,
            current,
            directory,
            children,
        ) = reply
        expires_at = float(_text(deadline))
        if (
            current is None
            or directory is None
            or _text(generation)
            not in [
                f"{began}:{_text(directory)}"
                for began in self._listings.served(_text(current))
            ]
            or self.clock.now() >= expires_at
        ):
            return ListResult(status=LookupStatus.EXPIRED), None
        entries = [_text(child) for child in children]
        named = None if version is None else _text(version)
        if _text(partial) == "1":
            return (
                ListResult(partial_entries=entries, version=named),
                expires_at,
            )
        return (
            ListResult(
                entries=entries, version=named, window=_text(window) == "1"
            ),
            expires_at,
        )

    async def read_dirs(
        self, folders: Sequence[str], excluded: tuple[str, ...] = ()
    ) -> dict[str, DirRead]:
        kept = self._listings.whole(folders[-1])
        if kept is not None:
            return {folders[-1]: kept}
        await self._flush_seed()
        mark = self._listings.mark()
        reply = await cast(
            Awaitable[list[list[Any]]],
            self._client.eval(
                _READ_TREE,
                1,
                self._generation_key,
                self._children_prefix,
                self._entry_prefix,
                TREE_READ_PAGE,
                json.dumps([path.rstrip("/") for path in excluded]),
                *folders,
            ),
        )
        read: dict[str, DirRead] = {}
        for path, listed, *rest in reply:
            listing, expires_at = self._parse_listing(listed)
            rows: dict[str, FileStat] | None = None
            if expires_at is not None:
                if rest:
                    children = listing.entries or listing.partial_entries or []
                    rows = {
                        child: parse_row(raw)
                        for child, raw in zip(children, rest[0], strict=True)
                        if raw is not None
                    }
                self._listings.keep(
                    mark, _text(path), listing, expires_at, rows or {}
                )
            read[_text(path)] = DirRead(listing, rows, mark, expires_at)
        return read

    def serves_ahead(self, read: DirRead) -> bool:
        return self._listings.stands(read)

    async def held_dirs(self, folders: Sequence[str]) -> dict[str, DirStamp]:
        if not folders:
            return {}
        await self._flush_seed()
        held: dict[str, DirStamp] = {}
        # Asked about the sentinel, which every listing holds, so a listing
        # comes without its children.
        async for i, reply in self._eval_each(
            _READ_LISTING,
            [
                (
                    [
                        self._generation_key,
                        f"{self._directory_generation_prefix}{folder}",
                    ],
                    [self._children_prefix, folder, ""],
                )
                for folder in folders
            ],
        ):
            if isinstance(reply, Exception):
                raise reply
            listing, _ = self._parse_listing(reply)
            if listing.entries is not None:
                held[folders[i]] = DirStamp(listing.version, _text(reply[0]))
        return held

    async def set_partial_dir(
        self,
        vfs_path: str,
        entries: Sequence[tuple[str, FileStat]],
        expired_at: datetime | None = None,
    ) -> None:
        await self._set_dir(
            vfs_path, entries, expired_at, partial=True, evict=False
        )

    @_counts_listing_write
    async def _set_dir(
        self,
        vfs_path: str,
        entries: Sequence[tuple[str, FileStat]],
        expired_at: datetime | None,
        *,
        partial: bool,
        evict: bool,
        excluded: tuple[str, ...] = (),
        version: str | None = None,
        refill: str | None = None,
    ) -> list[Evicted] | None:
        await self._flush_seed()
        # A refill's listing is of the generation its fetch began in.
        began, space, token = (refill or "").rpartition(" ")
        generation = (
            began if space else await self._generation(self._generation_key)
        )
        directory_generation = await self._generation(
            f"{self._directory_generation_prefix}{vfs_path}"
        )
        keys, args = self._listing_write(
            vfs_path,
            entries,
            f"{generation}:{directory_generation}",
            expired_at,
            token,
            partial=partial,
            window=not partial and not evict,
            excluded=excluded if evict else (),
            version=None if partial else version,
        )
        if not evict:
            accepted = await self._eval_complete(_WRITE_LISTING, keys, args)
            return [] if accepted is not None else None
        # One script, so no other writer lands between reading the previous
        # listing and replacing it; the diff is against the true predecessor.
        result = cast(
            tuple[list[str | bytes], list[int]] | None,
            await self._eval_complete(_SWAP_LISTING, keys, args),
        )
        return None if result is None else self._evicted(*result)

    def _listing_write(
        self,
        vfs_path: str,
        entries: Sequence[tuple[str, FileStat]],
        generation: str,
        expired_at: datetime | None,
        token: str,
        *,
        partial: bool = False,
        window: bool = False,
        excluded: tuple[str, ...] = (),
        version: str | None = None,
        held: dict[str, JsonValue] | None = None,
    ) -> _ScriptCall:
        """The keys and arguments ``_WRITE_LISTING`` and ``_SWAP_LISTING``
        write a listing from.

        Args:
            vfs_path (str): the listed directory's key.
            entries (Sequence[tuple[str, FileStat]]): its children.
            generation (str): the listing's generation, the index's and the
                folder's.
            expired_at (datetime | None): optional freshness deadline.
            token (str): the refill token's count, "" for no refill.
            partial (bool): incomplete page.
            window (bool): capped view which proves nothing absent.
            excluded (tuple[str, ...]): nested mounts to preserve.
            version (str | None): backend listing version.
            held (dict[str, JsonValue] | None): what tells a live listing
                the write gives way to; None replaces any.
        """
        prefix = "/" if vfs_path == "/" else vfs_path + "/"
        rows = [(prefix + name, row_json(entry)) for name, entry in entries]
        listing = IndexDirectory(
            entries=[path for path, _ in rows],
            folders=[
                int(entry.type is FileType.DIRECTORY) for _, entry in entries
            ],
            expires_at=self.clock.now() + self._ttl
            if expired_at is None
            else expired_at.timestamp(),
            generation=generation,
            partial=partial,
            version=version,
            window=window,
        )
        keys = [
            self._children_key(vfs_path),
            self._tombstone_prefix + vfs_path,
            self._paths_key,
            self._generation_key,
            f"{self._directory_generation_prefix}{vfs_path}",
        ]
        args = [
            listing.model_dump_json(),
            self._entry_prefix,
            self._children_prefix,
            self._tombstone_prefix,
            self._directory_generation_prefix,
            json.dumps([p.rstrip("/") for p in excluded]),
            self._ids.uuid7(),
            token,
            "" if held is None else json.dumps(held),
            *(value for row in rows for value in row),
        ]
        return keys, args

    @staticmethod
    def _evicted(gone: list[str | bytes], folders: list[int]) -> list[Evicted]:
        return [
            Evicted(_text(path), folder=bool(flag))
            for path, flag in zip(gone, folders, strict=True)
        ]

    @_counts_listing_write
    async def refill_dirs(
        self,
        listings: Sequence[tuple[str, Sequence[tuple[str, FileStat]]]],
        token: str,
        expired_at: datetime | None = None,
        *,
        excluded: tuple[str, ...] = (),
        refused: Mapping[str, str] | None = None,
        written: dict[str, list[Evicted]] | None = None,
    ) -> dict[str, list[Evicted]]:
        written = {} if written is None else written
        if not listings:
            return written
        await self._flush_seed()
        folders = [folder for folder, _ in listings]
        index, *current = await self._client.mget(
            [self._generation_key, *self._directory_keys(folders)]
        )
        directories = await self._begin_generations(folders, current)
        began, _, count = token.rpartition(" ")
        held: dict[str, JsonValue] = {
            "now": self.clock.now(),
            "served": []
            if index is None
            else list(self._listings.served(_text(index))),
        }
        failed: Exception | None = None
        async for i, answer in self._eval_each(
            _SWAP_LISTING,
            [
                self._listing_write(
                    folder,
                    entries,
                    f"{began}:{directories[folder]}",
                    expired_at,
                    count,
                    excluded=excluded,
                    held={**held, "refused": (refused or {}).get(folder)},
                )
                for folder, entries in listings
            ],
        ):
            if isinstance(answer, Exception):
                failed = failed or answer
            # None is a retired fetch's answer, 0 a live listing's that stayed.
            elif answer:
                written[folders[i]] = self._evicted(*answer)
        if failed is not None:
            raise failed
        return written

    async def entries(self) -> dict[str, FileStat]:
        await self._flush_seed()
        entries: dict[str, FileStat] = {}
        cursor = 0
        while True:
            cursor, keys = await self._client.scan(
                cursor, match=f"{glob_escape(self._entry_prefix)}*", count=500
            )
            rows = await self._client.mget(keys) if keys else []
            for key, raw in zip(keys, rows, strict=True):
                if raw is not None:
                    vfs_path = _text(key).removeprefix(self._entry_prefix)
                    entries[vfs_path] = parse_row(raw)
            if cursor == 0:
                return entries

    async def refill_token(self) -> str:
        await self._flush_seed()
        token = await cast(
            Awaitable[str | bytes],
            self._client.eval(
                _REFILL_TOKEN,
                3,
                self._generation_key + "-observations",
                self._generation_key + "-observed",
                self._generation_key,
                self._ids.uuid7(),
                self._ids.uuid7(),
            ),
        )
        return _text(token)

    async def _refuse_refills(self) -> None:
        """Refuse every refill token taken before now: the next one starts
        a new epoch."""
        await self._client.delete(
            self._generation_key + "-observations",
            self._generation_key + "-observed",
        )

    async def invalidate_missing(self, paths: Sequence[str]) -> bool:
        await self._flush_seed()
        if not paths:
            return False
        if self._listings.allows(paths) and not self._listings.contradicts(
            paths
        ):
            return False
        changed = False
        try:
            for page in batched(paths, _OBSERVED_PAGE):
                changed |= bool(
                    await cast(
                        Awaitable[int],
                        self._client.eval(
                            _INVALIDATE_MISSING,
                            4,
                            self._children_prefix,
                            self._generation_key + "-observations",
                            self._directory_generation_prefix,
                            self._generation_key + "-observed",
                            self.clock.now(),
                            _OBSERVED_PATHS,
                            self._ids.uuid7(),
                            *page,
                        ),
                    )
                )
        except BaseException:
            self._listings.wrote()
            raise
        if changed or self._listings.contradicts(paths):
            self._listings.wrote()
        return changed

    @_counts_listing_write
    async def invalidate_entry(self, vfs_path: str) -> None:
        await self._flush_seed()
        folder = vfs_path.rsplit("/", 1)[0] or "/"
        await self._eval_complete(
            _DELETE_ENTRY,
            [
                self._paths_key,
                self._children_key(folder),
                self._tombstone_prefix + folder,
                f"{self._directory_generation_prefix}{folder}",
                self._entry_key(vfs_path),
            ],
            [
                self._entry_prefix,
                self._children_prefix,
                self._tombstone_prefix,
                self._directory_generation_prefix,
                vfs_path,
                self._ids.uuid7(),
            ],
        )

    @_counts_listing_write
    async def invalidate_dir(self, vfs_path: str) -> None:
        await self._flush_seed()
        # The child list becomes a tombstone, so the next complete listing
        # can still tell which children went away.
        await cast(
            Awaitable[None],
            self._client.eval(
                _BURY_LISTING,
                4,
                self._children_key(vfs_path),
                self._tombstone_prefix + vfs_path,
                f"{self._directory_generation_prefix}{vfs_path}",
                self._paths_key,
                self._entry_prefix,
                self._children_prefix,
                self._tombstone_prefix,
                self._directory_generation_prefix,
            ),
        )

    async def _delete_paths(
        self,
        prefixes: list[str],
        vfs_path: str,
        excluded: tuple[str, ...] = (),
        remember: bool = False,
    ) -> None:
        cursor = ""
        while True:
            raw = await self._eval_complete(
                _DELETE_PATHS,
                [self._paths_key],
                [
                    self._entry_prefix,
                    self._children_prefix,
                    self._tombstone_prefix,
                    self._directory_generation_prefix,
                    json.dumps(prefixes),
                    vfs_path,
                    json.dumps([p.rstrip("/") for p in excluded]),
                    cursor,
                    str(REGISTRY_PAGE),
                    "1" if remember else "0",
                ],
            )
            cursor = _text(cast(str | bytes, raw))
            if not cursor:
                return

    @_counts_listing_write
    async def invalidate_prefix(
        self,
        vfs_path: str,
        *,
        excluded: tuple[str, ...] = (),
        remember: bool = False,
    ) -> None:
        await self._flush_seed()
        await self._refuse_refills()
        # Tombstones survive until the next complete listing proves removals.
        await self._delete_paths([self._entry_prefix], vfs_path, excluded)
        await self._delete_paths(
            [self._children_prefix, self._directory_generation_prefix],
            vfs_path,
            excluded,
            remember,
        )

    async def holds_subtree(self, vfs_path: str) -> bool:
        await self._flush_seed()
        cursor = ""
        while True:
            raw = await self._eval_complete(
                _HOLDS_SUBTREE,
                [self._paths_key],
                [self._children_prefix, vfs_path, cursor, str(REGISTRY_PAGE)],
            )
            found, after = cast(tuple[int, str | bytes], raw)
            if found == 1:
                return True
            cursor = _text(after)
            if not cursor:
                return False

    @_counts_listing_write
    async def invalidate(self) -> None:
        await self._refuse_refills()
        await self._flush_seed()
        # One atomic generation change expires all listings without racing
        # another client's refill or resurrecting a concurrently removed path.
        await self._renew(self._ids.uuid7())

    @_counts_listing_write
    async def outdate(self) -> None:
        """A new generation expires the listings for every reader but this
        process's running commands, which know the one it replaced
        (``ListingMemo.served``). A refill in flight is kept, as of the generation it
        began in."""
        await self._flush_seed()
        after = self._ids.uuid7()
        before = await self._renew(after)
        if before:
            self._listings.dropped(before, after)

    async def _renew(self, generation: str) -> str:
        """Give the index a new generation, answering the one it had, ``""``
        for none.

        Args:
            generation (str): the new one.
        """
        before = await cast(
            Awaitable[str | bytes],
            self._client.eval(
                _RENEW_INDEX,
                1,
                self._generation_key,
                generation,
                DROPS_KEPT,
            ),
        )
        return _text(before)

    @_counts_listing_write
    async def clear(self) -> None:
        await self._refuse_refills()
        async with self._seed_lock:
            self._pending_seeds.clear()
            await self._delete_paths([self._entry_prefix], "/")
            await self._delete_paths(
                [
                    self._children_prefix,
                    self._tombstone_prefix,
                    self._directory_generation_prefix,
                ],
                "/",
            )
            await self._client.delete(self._generation_key)

    async def close(self) -> None:
        if self._closed:
            return
        try:
            await self._flush_seed()
        finally:
            self._listings.close()
        if self._owns_client:
            await self._client.aclose()
        await super().close()
