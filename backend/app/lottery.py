"""Selection algorithm for confirmed submission lotteries."""
import random


def select_members(members, rng=None, target=5):
    """Return IDs selected from eligible snapshot dicts; never mutate the snapshot."""
    rng = rng or random.SystemRandom()
    eligible = [m for m in members if m["status"] == "eligible"]
    # Shuffle first so stable sorting breaks ties randomly.
    rng.shuffle(eligible)
    priority = sorted((m for m in eligible if m["missed"] >= 2),
                      key=lambda m: -m["missed"])
    selected = priority[:target]
    chosen = {m["id"] for m in selected}
    ordinary = [m for m in eligible if m["id"] not in chosen and m["streak"] < 2]
    selected.extend(ordinary[:max(0, target - len(selected))])
    chosen = {m["id"] for m in selected}
    fallback = sorted((m for m in eligible if m["id"] not in chosen), key=lambda m: m["streak"])
    selected.extend(fallback[:max(0, target - len(selected))])
    return {m["id"] for m in selected}
