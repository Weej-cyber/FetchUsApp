// Start Walk and Complete Walk are saved on the phone first, then sent to
// the database. With no signal (inside a building), they wait on the phone
// and go out on their own as soon as the app is open with a connection, or
// when the walker taps Sync Now. Every time saved is the moment the button
// was tapped, not the moment the save reaches the database, so the client's
// text and the walk record show the real times.
import { supabase } from './supabase'

const DB_NAME = 'fetchus-offline'
const STORE = 'walk_actions'
const RETRY_MS = 30000
const SENT_KEY = 'fetchus_walks_sent'
const WAITED_KEY = 'fetchus_walks_waited'

function setFlag(key, on) {
  try { on ? localStorage.setItem(key, '1') : localStorage.removeItem(key) } catch { /* storage unavailable */ }
}

function hasFlag(key) {
  try { return localStorage.getItem(key) === '1' } catch { return false }
}

let dbPromise = null
let flushing = null
let lastError = null
const listeners = new Set()

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'seq', autoIncrement: true })
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  }
  return dbPromise
}

function done(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function objectStore(mode) {
  const db = await openDb()
  return db.transaction(STORE, mode).objectStore(STORE)
}

function notify() {
  listeners.forEach(fn => fn())
}

export function subscribe(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export async function getPending() {
  return done((await objectStore('readonly')).getAll())
}

export function getSyncError() {
  return lastError
}

// Set when saves that had to wait on the phone have all gone through, so
// the walker sees a clear "All walks sent" instead of the box just vanishing.
// Kept until she taps OK, even if it went through while she was elsewhere.
// Saves that go straight through with good signal don't show it.
export function getAllSent() {
  return hasFlag(SENT_KEY)
}

export function clearAllSent() {
  setFlag(SENT_KEY, false)
  notify()
}

async function add(action) {
  await done((await objectStore('readwrite')).add(action))
  notify()
  flush()
}

async function remove(seq) {
  await done((await objectStore('readwrite')).delete(seq))
  notify()
}

// No signal or a signal too weak to finish shows up as a failed fetch.
// Those wait and retry. Anything else is a real problem worth showing.
function isNetworkError(err) {
  return !navigator.onLine || /fetch|network|load failed|timed out|offline/i.test(err?.message || String(err))
}

export function queueStart({ walkId, walkerId, requestId, startedAt, display }) {
  return add({ type: 'start', walkId, walkerId, requestId, startedAt, display })
}

export function queueComplete({ walkId, requestId, completedAt, duration, notes, photo }) {
  return add({ type: 'complete', walkId, requestId, completedAt, duration, notes, photo })
}

async function uploadPhoto(action) {
  const path = `${action.walkId}/${action.photo.name}`
  const blob = new Blob([action.photo.buffer], { type: action.photo.type })
  const { error } = await supabase.storage.from('walk-photos').upload(path, blob, { contentType: action.photo.type })
  // A retry after a dropped connection can find the photo already uploaded.
  if (error && !/exists|duplicate/i.test(error.message || '')) {
    if (isNetworkError(error)) throw error
    console.error('Walk photo upload failed, completing without it:', error)
    return null
  }
  return supabase.storage.from('walk-photos').getPublicUrl(path).data?.publicUrl || null
}

async function send(action) {
  if (action.type === 'start') {
    const { error } = await supabase.from('walks').upsert({
      id: action.walkId,
      walker_id: action.walkerId,
      booking_id: null,
      walk_request_id: action.requestId,
      started_at: action.startedAt,
      notes: null,
    }, { onConflict: 'id', ignoreDuplicates: true })
    if (error) throw error
    if (action.requestId) {
      const { error: reqError } = await supabase.from('walk_requests')
        .update({ status: 'in_progress' })
        .eq('id', action.requestId)
        .neq('status', 'completed')
      if (reqError) throw reqError
    }
    return
  }

  const photo_url = action.photo ? await uploadPhoto(action) : null
  const { error } = await supabase.from('walks').update({
    completed_at: action.completedAt,
    duration: action.duration,
    notes: action.notes,
    photo_url,
  }).eq('id', action.walkId)
  if (error) throw error
  if (action.requestId) {
    const { error: reqError } = await supabase.from('walk_requests').update({
      status: 'completed',
      notes: action.notes,
    }).eq('id', action.requestId)
    if (reqError) throw reqError
  }
}

async function runFlush() {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return false

  let sent = 0
  for (const action of await getPending()) {
    try {
      await send(action)
    } catch (err) {
      // Stop here so the saves still go out in the order they were tapped.
      lastError = isNetworkError(err) ? null : (err.message || 'Unknown error')
      setFlag(WAITED_KEY, true)
      if (lastError) console.error('Walk sync failed:', err)
      notify()
      return false
    }
    await remove(action.seq)
    sent++
  }
  lastError = null
  if (sent && hasFlag(WAITED_KEY)) {
    setFlag(SENT_KEY, true)
    setFlag(WAITED_KEY, false)
  }
  notify()
  return true
}

// Returns true when everything on the phone has reached the database.
export function flush() {
  if (!flushing) flushing = runFlush().finally(() => { flushing = null })
  return flushing
}

// Sends anything waiting when the app opens, when signal comes back, when
// the app comes back to the screen, and every 30 seconds while anything is
// still waiting.
export function startAutoSync() {
  const tryFlush = () => { flush() }
  const onVisible = () => { if (document.visibilityState === 'visible') flush() }
  window.addEventListener('online', tryFlush)
  document.addEventListener('visibilitychange', onVisible)
  const timer = setInterval(async () => {
    if ((await getPending()).length) flush()
  }, RETRY_MS)
  flush()
  return () => {
    window.removeEventListener('online', tryFlush)
    document.removeEventListener('visibilitychange', onVisible)
    clearInterval(timer)
  }
}
