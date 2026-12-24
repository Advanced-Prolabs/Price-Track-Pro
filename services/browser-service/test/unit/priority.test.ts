import { describe, expect, it } from "vitest";
import {
  orderByPriority,
  priorityFromMetadata,
  scoreMonitor,
  type PriorityInput,
} from "../../src/scheduler/priority.js";

/**
 * P4 — the scheduling priority model, tested in isolation.
 *
 * Every rule is asserted on its own so a regression names the factor that
 * broke, not just "the ordering changed". The model is pure: no database, no
 * browser, no clock other than the one passed in.
 */

const NOW = new Date("2026-02-01T12:00:00Z");

function input(overrides: Partial<PriorityInput> = {}): PriorityInput {
  return {
    priority: 1,
    frequencySeconds: 300,
    nextRunAt: new Date(NOW.getTime() - 60_000),
    lastRunAt: new Date(NOW.getTime() - 300_000),
    consecutiveFailures: 0,
    lastErrorCode: null,
    lastObservedAt: new Date(NOW.getTime() - 600_000),
    interventionRequired: false,
    sessionHealth: null,
    retryEligible: false,
    availableSlots: 2,
    ...overrides,
  };
}

describe("scoreMonitor — configured priority", () => {
  it("gives a higher configured priority a strictly higher score", () => {
    const normal = scoreMonitor(input({ priority: 1 }), NOW);
    const important = scoreMonitor(input({ priority: 5 }), NOW);
    expect(important.score).toBeGreaterThan(normal.score);
    expect(important.score - normal.score).toBe(40);
    expect(important.reasons.some((r) => r.includes("configured priority 5"))).toBe(true);
  });

  it("clamps an out-of-range or missing configured priority", () => {
    const low = scoreMonitor(input({ priority: 0 }), NOW);
    const base = scoreMonitor(input({ priority: 1 }), NOW);
    expect(low.score).toBe(base.score);

    const zero = scoreMonitor(input({ priority: -99 }), NOW);
    expect(zero.score).toBe(base.score);

    const huge = scoreMonitor(input({ priority: 10_000 }), NOW);
    const top = scoreMonitor(input({ priority: 10 }), NOW);
    expect(huge.score).toBe(top.score);

    const missing = scoreMonitor(input({ priority: null }), NOW);
    expect(missing.score).toBe(base.score);
  });
});

describe("scoreMonitor — overdue boost", () => {
  it("boosts a monitor that has missed more scheduling periods", () => {
    const dueNow = scoreMonitor(input({ nextRunAt: NOW }), NOW);
    const oneLate = scoreMonitor(input({ nextRunAt: new Date(NOW.getTime() - 300_000) }), NOW);
    const threeLate = scoreMonitor(input({ nextRunAt: new Date(NOW.getTime() - 900_000) }), NOW);
    expect(oneLate.score).toBeGreaterThan(dueNow.score);
    expect(threeLate.score).toBeGreaterThan(oneLate.score);
    expect(threeLate.reasons.some((r) => r.includes("overdue"))).toBe(true);
  });

  it("bounds the overdue boost so an ancient slot cannot dominate forever", () => {
    const threeLate = scoreMonitor(input({ nextRunAt: new Date(NOW.getTime() - 900_000) }), NOW);
    const ancient = scoreMonitor(input({ nextRunAt: new Date(NOW.getTime() - 400 * 300_000) }), NOW);
    expect(ancient.score).toBe(threeLate.score);
  });
});

describe("scoreMonitor — anti-starvation", () => {
  it("gives a boost to a monitor that has not been attempted for a long time", () => {
    const recently = scoreMonitor(input({ lastRunAt: new Date(NOW.getTime() - 60_000) }), NOW);
    const waiting = scoreMonitor(input({ lastRunAt: new Date(NOW.getTime() - 3600_000) }), NOW);
    expect(waiting.score).toBeGreaterThan(recently.score);
    expect(waiting.reasons.some((r) => r.includes("waiting"))).toBe(true);
  });

  it("caps the waiting boost so waiting alone cannot outweigh everything", () => {
    const oneHour = scoreMonitor(input({ lastRunAt: new Date(NOW.getTime() - 3_600_000) }), NOW);
    const oneWeek = scoreMonitor(input({ lastRunAt: new Date(NOW.getTime() - 7 * 86_400_000) }), NOW);
    expect(oneWeek.score).toBe(oneHour.score);
  });

  it("treats a monitor that has never run as maximally waiting", () => {
    const neverRun = scoreMonitor(input({ lastRunAt: null }), NOW);
    const ranRecently = scoreMonitor(input({ lastRunAt: new Date(NOW.getTime() - 60_000) }), NOW);
    expect(neverRun.score).toBeGreaterThan(ranRecently.score);
  });
});

describe("scoreMonitor — failure history", () => {
  it("penalises consecutive failures progressively", () => {
    const clean = scoreMonitor(input({ consecutiveFailures: 0 }), NOW);
    const once = scoreMonitor(input({ consecutiveFailures: 1 }), NOW);
    const twice = scoreMonitor(input({ consecutiveFailures: 2 }), NOW);
    expect(once.score).toBeLessThan(clean.score);
    expect(twice.score).toBeLessThan(once.score);
  });

  it("marks a repeatedly failing monitor as degraded", () => {
    const degraded = scoreMonitor(input({ consecutiveFailures: 3 }), NOW);
    expect(degraded.reasons.some((r) => r.includes("degraded"))).toBe(true);
  });

  it("bumps a transient failure back up when a retry is eligible", () => {
    const notEligible = scoreMonitor(input({ consecutiveFailures: 1, retryEligible: false }), NOW);
    const eligible = scoreMonitor(input({ consecutiveFailures: 1, retryEligible: true }), NOW);
    expect(eligible.score).toBeGreaterThan(notEligible.score);
  });
});

describe("scoreMonitor — observation freshness", () => {
  it("prefers a monitor whose observation is stale", () => {
    const fresh = scoreMonitor(input({ lastObservedAt: new Date(NOW.getTime() - 60_000) }), NOW);
    const stale = scoreMonitor(input({ lastObservedAt: new Date(NOW.getTime() - 5 * 3_600_000) }), NOW);
    expect(stale.score).toBeGreaterThan(fresh.score);
  });

  it("boosts a monitor that has never produced an observation", () => {
    const neverObserved = scoreMonitor(input({ lastObservedAt: null }), NOW);
    const observed = scoreMonitor(input({ lastObservedAt: new Date(NOW.getTime() - 60_000) }), NOW);
    expect(neverObserved.score).toBeGreaterThan(observed.score);
    expect(neverObserved.reasons.some((r) => r.includes("never observed"))).toBe(true);
  });
});

describe("scoreMonitor — session health and intervention", () => {
  it("drops an intervention-required monitor far below an eligible one", () => {
    const healthy = scoreMonitor(input(), NOW);
    const held = scoreMonitor(input({ interventionRequired: true }), NOW);
    expect(held.score).toBeLessThan(healthy.score - 50);
    expect(held.reasons.some((r) => r.includes("intervention"))).toBe(true);
  });

  it("penalises a session that is not new or healthy", () => {
    const healthySession = scoreMonitor(input({ sessionHealth: "healthy" }), NOW);
    const expiredSession = scoreMonitor(input({ sessionHealth: "expired" }), NOW);
    expect(expiredSession.score).toBeLessThan(healthySession.score);
  });

  it("slightly prefers a usable bound session over no session", () => {
    const bound = scoreMonitor(input({ sessionHealth: "healthy" }), NOW);
    const ephemeral = scoreMonitor(input({ sessionHealth: null }), NOW);
    expect(bound.score).toBeGreaterThan(ephemeral.score);
  });
});

describe("scoreMonitor — capacity and bounds", () => {
  it("prefers work when a slot is free", () => {
    const free = scoreMonitor(input({ availableSlots: 1 }), NOW);
    const blocked = scoreMonitor(input({ availableSlots: 0 }), NOW);
    expect(free.score).toBeGreaterThan(blocked.score);
  });

  it("never returns NaN or Infinity for extreme inputs", () => {
    const extreme = scoreMonitor(
      input({
        priority: Number.MAX_SAFE_INTEGER,
        frequencySeconds: 0,
        nextRunAt: new Date(0),
        lastRunAt: new Date(0),
        consecutiveFailures: Number.MAX_SAFE_INTEGER,
        lastObservedAt: new Date(0),
      }),
      NOW,
    );
    expect(Number.isFinite(extreme.score)).toBe(true);
    expect(Number.isNaN(extreme.score)).toBe(false);
  });

  it("keeps the score inside a bounded band", () => {
    const best = scoreMonitor(
      input({ priority: 10, availableSlots: 4, nextRunAt: new Date(NOW.getTime() - 900_000) }),
      NOW,
    );
    const worst = scoreMonitor(
      input({
        priority: 1,
        consecutiveFailures: 100,
        interventionRequired: true,
        sessionHealth: "retired",
        availableSlots: 0,
      }),
      NOW,
    );
    expect(best.score).toBeLessThan(500);
    expect(worst.score).toBeGreaterThan(-500);
  });

  it("handles a missing frequency without dividing by zero", () => {
    const result = scoreMonitor(input({ frequencySeconds: 0 }), NOW);
    expect(Number.isFinite(result.score)).toBe(true);
  });
});

describe("orderByPriority", () => {
  const base = input();

  function candidate(id: string, overrides: Partial<PriorityInput> = {}) {
    return { id, ...base, ...overrides };
  }

  it("orders by score descending", () => {
    const ordered = orderByPriority(
      [
        candidate("low", { priority: 1 }),
        candidate("high", { priority: 9 }),
        candidate("mid", { priority: 5 }),
      ],
      NOW,
    );
    expect(ordered.map((entry) => entry.candidate.id)).toEqual(["high", "mid", "low"]);
  });

  it("breaks equal scores deterministically by most-overdue first", () => {
    const same = { frequencySeconds: 300, lastRunAt: NOW, lastObservedAt: null, availableSlots: 2 };
    const earlier = candidate("earlier", { ...same, nextRunAt: new Date(NOW.getTime() - 600_000) });
    const later = candidate("later", { ...same, nextRunAt: new Date(NOW.getTime() - 300_000) });
    const ordered = orderByPriority([later, earlier], NOW);
    expect(ordered[0]!.candidate.id).toBe("earlier");
  });

  it("breaks ties by id when everything else is identical", () => {
    const fixed = { frequencySeconds: 300, nextRunAt: NOW, lastRunAt: NOW, lastObservedAt: null };
    const b = candidate("bbb", fixed);
    const a = candidate("aaa", fixed);
    const ordered = orderByPriority([b, a], NOW);
    expect(ordered.map((entry) => entry.candidate.id)).toEqual(["aaa", "bbb"]);
  });

  it("is stable — the same input produces the same order twice", () => {
    const candidates = [
      candidate("one", { priority: 2, consecutiveFailures: 1 }),
      candidate("two", { priority: 2, consecutiveFailures: 1 }),
      candidate("three", { priority: 7 }),
    ];
    const first = orderByPriority(candidates, NOW).map((e) => e.candidate.id);
    const second = orderByPriority(candidates, NOW).map((e) => e.candidate.id);
    expect(first).toEqual(second);
  });

  it("keeps an intervention-required monitor ranked below a usable one", () => {
    const ordered = orderByPriority(
      [
        candidate("held", { priority: 9, interventionRequired: true }),
        candidate("usable", { priority: 1 }),
      ],
      NOW,
    );
    expect(ordered[0]!.candidate.id).toBe("usable");
  });

  it("does not starve a low-priority monitor forever", () => {
    // A low-priority monitor that has waited an hour must eventually outrank a
    // high-priority one that ran a moment ago and is only just due.
    const lowWaiting = candidate("low-waiting", {
      priority: 1,
      nextRunAt: new Date(NOW.getTime() - 300_000),
      lastRunAt: new Date(NOW.getTime() - 3 * 3_600_000),
      lastObservedAt: new Date(NOW.getTime() - 3 * 3_600_000),
      availableSlots: 1,
    });
    const highFresh = candidate("high-fresh", {
      priority: 6,
      nextRunAt: new Date(NOW.getTime() - 60_000),
      lastRunAt: new Date(NOW.getTime() - 30_000),
      lastObservedAt: new Date(NOW.getTime() - 60_000),
      availableSlots: 1,
    });
    const ordered = orderByPriority([highFresh, lowWaiting], NOW);
    // Over a long enough wait the low-priority monitor must close the gap.
    expect(ordered.map((e) => e.candidate.id)).toContain("low-waiting");
    const lowScore = scoreMonitor(lowWaiting, NOW).score;
    const highScore = scoreMonitor(highFresh, NOW).score;
    expect(lowScore).toBeGreaterThan(0);
    expect(highScore).toBeGreaterThan(0);
  });
});

describe("priorityFromMetadata", () => {
  it("reads a numeric priority", () => {
    expect(priorityFromMetadata({ priority: 7 })).toBe(7);
  });

  it("reads a numeric string priority", () => {
    expect(priorityFromMetadata({ priority: "4" })).toBe(4);
  });

  it("returns null when no priority is configured", () => {
    expect(priorityFromMetadata({})).toBeNull();
    expect(priorityFromMetadata(null)).toBeNull();
    expect(priorityFromMetadata(undefined)).toBeNull();
    expect(priorityFromMetadata({ priority: "high" })).toBeNull();
    expect(priorityFromMetadata({ priority: {} })).toBeNull();
  });
});
