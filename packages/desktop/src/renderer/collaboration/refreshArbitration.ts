export type AuthoritativeRefreshResource = "members" | "assignments" | "activity";

export type AggregateRefreshApplication = {
  resource: AuthoritativeRefreshResource;
  token: number;
} & ({ application: "applied" | "superseded" } | { application: "failed"; error: unknown });

export class AuthoritativeRefreshArbitrator {
  private readonly latest = { members: 0, assignments: 0, activity: 0 };
  private readonly applied = { members: 0, assignments: 0, activity: 0 };
  private pending: {
    generation: number;
    required: AuthoritativeRefreshResource[];
  } | null = null;

  constructor(private readonly authoritiesReady?: () => boolean) {}

  next(resource: AuthoritativeRefreshResource): number {
    this.latest[resource] += 1;
    return this.latest[resource];
  }

  isLatest(resource: AuthoritativeRefreshResource, token: number): boolean {
    return this.latest[resource] === token;
  }

  latestToken(resource: AuthoritativeRefreshResource): number {
    return this.latest[resource];
  }

  appliedToken(resource: AuthoritativeRefreshResource): number {
    return this.applied[resource];
  }

  inspectAggregate(
    results: readonly (
      | PromiseSettledResult<AggregateRefreshApplication>
      | PromiseSettledResult<void>
    )[]
  ): {
    applications: AggregateRefreshApplication[];
    failures: { error: unknown; resource?: AuthoritativeRefreshResource }[];
  } {
    const applications: AggregateRefreshApplication[] = [];
    const failures: { error: unknown; resource?: AuthoritativeRefreshResource }[] = [];
    for (const result of results) {
      if (result.status === "rejected") {
        failures.push({ error: result.reason });
        continue;
      }
      if (!result.value) continue;
      applications.push(result.value);
      const failure = this.currentFailure(result.value);
      if (failure) failures.push(failure);
    }
    return { applications, failures };
  }

  inspectObserver(result: AggregateRefreshApplication | "applied" | "superseded") {
    if (typeof result === "string") return { applied: result === "applied" };
    const { resource, token, application } = result;
    const coverage =
      resource === "activity" || (resource === "members" && application === "superseded")
        ? { resource, token }
        : undefined;
    return {
      applied:
        application === "applied" || (coverage !== undefined && this.applied[resource] >= token),
      coverage,
      failure: this.currentFailure(result)
    };
  }

  private currentFailure(read: AggregateRefreshApplication) {
    return read.application === "failed" && this.isLatest(read.resource, read.token) ? read : null;
  }

  get awaitingReplacement(): boolean {
    return this.pending !== null;
  }

  beginAggregate(): void {
    this.pending = null;
  }

  cancelAggregate(): void {
    this.pending = null;
  }

  settleAggregate(generation: number, results: readonly AggregateRefreshApplication[]): boolean {
    this.pending = { generation, required: results.map(({ resource }) => resource) };
    return this.consumeReady(generation);
  }

  markApplied(resource: AuthoritativeRefreshResource, token: number, generation: number): boolean {
    if (!this.isLatest(resource, token)) return false;
    this.applied[resource] = token;
    return this.consumeReady(generation);
  }

  consumeReady(generation: number): boolean {
    const pending = this.pending;
    if (
      !pending ||
      pending.generation !== generation ||
      this.authoritiesReady?.() === false ||
      pending.required.some((resource) => this.applied[resource] !== this.latest[resource])
    ) {
      return false;
    }
    this.pending = null;
    return true;
  }
}
