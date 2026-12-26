import { describe, it, expect } from "vitest";
import { PipelineTelemetryService, statsOverTimelines, type TelemetryEvent } from "../telemetry.js";

const NOW = Date.parse("2026-01-01T12:00:30.000Z");
const at = (minutesAgo: number, i: number): TelemetryEvent => ({
  id: `TEST_evt_${minutesAgo}_${i}`,
  jobId: "TEST_job_a",
  timestamp: new Date(NOW - minutesAgo * 60_000).toISOString(),
  phase: "discovery",
  status: "started",
  metadata: {},
  level: "info",
  source: "gateway",
});

describe("telemetry statistics: one rate window for every answer", () => {
  it("averages the filled minutes of the last ten by the clock and leaves older events out", () => {
    const events = [at(0, 1), at(0, 2), at(3, 1), at(10, 1), at(25, 1)];
    const stats = statsOverTimelines([{ jobId: "TEST_job_a", events, cutOff: false }], NOW);
    expect(stats.eventsPerMinute).toBe(1.5);
    expect(stats.totalEvents).toBe(5);
    expect(stats.cutOffJobs).toEqual([]);
  });

  it("gives the same rate for all jobs as for the jobs a caller may read when those are all the jobs", () => {
    const service = new PipelineTelemetryService();
    service.emit("TEST_job_a", "discovery", "started");
    service.emit("TEST_job_b", "discovery", "completed");
    expect(service.getStats()).toEqual(service.getStats(["TEST_job_a", "TEST_job_b"]));
    // Two events in one filled minute, counted the same way for all jobs and for a caller's jobs.
    expect(service.getStats().eventsPerMinute).toBe(2);
    expect(service.getStats(["TEST_job_a", "TEST_job_b"]).eventsPerMinute).toBe(2);
    expect(service.getStats(["TEST_job_a"]).eventsPerMinute).toBe(1);
  });

  it("lists a job whose oldest events were dropped at the per-job limit as cut off", () => {
    const service = new PipelineTelemetryService();
    for (let i = 0; i < 501; i++) service.emit("TEST_job_long", "discovery", "started");
    service.emit("TEST_job_short", "discovery", "started");
    const stats = service.getStats();
    expect(stats.cutOffJobs).toEqual(["TEST_job_long"]);
    expect(service.isCutOff("TEST_job_long")).toBe(true);
    expect(service.isCutOff("TEST_job_short")).toBe(false);
    expect(stats.totalEvents).toBe(501);
  });
});
