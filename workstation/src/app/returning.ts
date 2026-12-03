/**
 * Small things the welcome screens need to know about coming back. None of it is a record: the
 * account, its spaces and its pages are all on the server.
 */

const KEY = 'sw-signed-in-before';

/** Whether someone has signed in on this browser before, to greet them as returning. */
export function signedInHereBefore() {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}
export function noteSignedInHere() {
  try {
    localStorage.setItem(KEY, '1');
  } catch {
    // Private browsing: the sign-in page says the general thing instead.
  }
}

/**
 * Set the moment someone signs back in to an account they already had, and taken once by the
 * first screen after it, which greets them. A new account is welcomed by the start screen instead.
 */
let back = false;
export function markSignedIn(created: boolean) {
  back = !created;
}
export function takeSignedBackIn() {
  const was = back;
  back = false;
  return was;
}
