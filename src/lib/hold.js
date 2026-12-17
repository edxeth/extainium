// Whether an available update is held back: paused for its record, or younger
// than the minimum release age (Files & settings > "Wait N days before
// offering an update"). A held update is not offered: trackedView gives it the
// state "paused" or "waiting" instead of "update", so the badge, the popup,
// Update all (installUpdate) and the list sections leave it out alike.

export const DAY_MS = 24 * 60 * 60 * 1000;
export const MIN_RELEASE_AGE_MAX_DAYS = 365;

// days when it is a minimum release age the setting takes: a whole number
// from 0 (off) to MIN_RELEASE_AGE_MAX_DAYS. Throws naming the value otherwise.
export function checkMinReleaseAge(days) {
  if (!Number.isInteger(days) || days < 0 || days > MIN_RELEASE_AGE_MAX_DAYS) {
    throw new Error(`set minimum release age: not a whole number of days from 0 to ${MIN_RELEASE_AGE_MAX_DAYS}: ${JSON.stringify(days) ?? String(days)}`);
  }
  return days;
}

// The hold of an available update at time now (ms): { kind: "paused" } while
// its record is paused; { kind: "waiting", until } while now is before
// since + minAgeDays days, where since (ms) is the release's publish date
// (GitHub) or when Extainium first saw the version (other sources); else
// null. An unknown since (null, NaN) holds nothing back: a missing date must
// not hide an update for ever.
export function updateHold({ paused, since, minAgeDays, now }) {
  if (paused) return { kind: "paused" };
  if (!(minAgeDays > 0) || !Number.isFinite(since)) return null;
  const until = since + minAgeDays * DAY_MS;
  return now < until ? { kind: "waiting", until } : null;
}
