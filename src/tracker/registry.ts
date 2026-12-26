import { err, type TrackerConfig } from "../domain/types.js";
import type { Logger } from "../logging/logger.js";
import type { AdapterResult, IssueTrackerAdapter, TrackerAdapterProfile } from "./adapter.js";
import { linearAdapterProfile } from "./linear.js";

export class TrackerRegistry {
  private readonly profiles = new Map<string, TrackerAdapterProfile>();

  constructor(initialProfiles: readonly TrackerAdapterProfile[] = [linearAdapterProfile]) {
    for (const profile of initialProfiles) {
      this.register(profile);
    }
  }

  public register(profile: TrackerAdapterProfile): void {
    this.profiles.set(profile.kind.trim().toLowerCase(), profile);
  }

  public getProfile(kind: string): TrackerAdapterProfile | undefined {
    return this.profiles.get(kind.trim().toLowerCase());
  }

  public supportedKinds(): readonly string[] {
    return [...this.profiles.keys()];
  }

  public createAdapter(options: {
    readonly trackerConfig: TrackerConfig;
    readonly env?: NodeJS.ProcessEnv;
    readonly logger: Logger;
    readonly fetchImpl?: typeof fetch;
  }): AdapterResult<IssueTrackerAdapter> {
    const profile = this.getProfile(options.trackerConfig.kind);
    if (!profile) {
      return err({
        category: "unsupported_tracker_kind",
        message: `Unsupported tracker.kind "${options.trackerConfig.kind}". Supported: ${this.supportedKinds().join(", ")}`,
      });
    }
    return profile.createAdapter({
      trackerConfig: options.trackerConfig,
      env: options.env ?? process.env,
      logger: options.logger,
      fetchImpl: options.fetchImpl,
    });
  }
}

export const defaultTrackerRegistry = new TrackerRegistry();
