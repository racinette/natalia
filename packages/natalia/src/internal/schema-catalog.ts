import type { RetentionValue, ScheduleTick, TimeBoundary } from "../types";
import type { StandardSchemaV1 } from "../types/standard-schema";
import type {
  RegisteredChildWorkflowMeta,
  RegisteredQueueMeta,
  RegisteredRequestMeta,
  RegisteredScheduleMeta,
  RegisteredStepMeta,
  RegisteredTopicMeta,
  RegisteredWorkflowMeta,
  StorageSchemaCatalog,
} from "./storage-backend";

interface RawIdentityLike {
  readonly schema?: StandardSchemaV1;
  readonly deriveIdentity?: (input: {
    readonly args: unknown;
    readonly metadata: unknown;
  }) => unknown;
  readonly deriveIdempotencyKey?: (identity: unknown) => string;
}

interface RawScheduleIdentityLike {
  readonly schema?: StandardSchemaV1;
  readonly deriveIdentity?: (input: {
    readonly params: unknown;
    readonly metadata: unknown;
  }) => unknown;
  readonly deriveIdempotencyKey?: (identity: unknown) => string;
}

interface RawRequestLike {
  readonly name?: string;
  readonly payload?: StandardSchemaV1;
  readonly response?: StandardSchemaV1;
  readonly errors?: Readonly<Record<string, unknown>>;
  readonly retention?: RetentionValue;
  readonly compensation?: {
    readonly result?: StandardSchemaV1;
    readonly errors?: Readonly<Record<string, unknown>>;
  };
}

interface RawQueueLike {
  readonly name?: string;
  readonly message?: StandardSchemaV1;
  readonly errors?: Readonly<Record<string, unknown>>;
  readonly defaultDelay?: TimeBoundary;
  readonly defaultTtl?: TimeBoundary | null;
  readonly retention?: RetentionValue;
  readonly deadLetterRetention?: RetentionValue;
}

interface RawTopicLike {
  readonly name?: string;
  readonly record?: StandardSchemaV1;
  readonly metadata?: StandardSchemaV1;
  readonly retention?: RetentionValue;
}

interface RawScheduleLike {
  readonly name?: string;
  readonly workflow?: RawWorkflowLike;
  readonly params?: StandardSchemaV1;
  readonly metadata?: StandardSchemaV1;
  readonly identity?: RawScheduleIdentityLike;
  readonly expression?:
    | string
    | ((input: { readonly params: unknown; readonly metadata: unknown }) => string);
  readonly timezone?:
    | string
    | ((input: { readonly params: unknown; readonly metadata: unknown }) => string);
  readonly retention?: RetentionValue;
  readonly start?: (input: {
    readonly tick: ScheduleTick;
    readonly params: unknown;
    readonly metadata: unknown;
  }) => Record<string, unknown>;
}

interface RawStepLike {
  readonly name?: string;
  readonly args?: StandardSchemaV1;
  readonly compensation?: {
    readonly result?: StandardSchemaV1;
    readonly requests?: Record<string, RawRequestLike>;
    readonly queues?: Record<string, RawQueueLike>;
    readonly topics?: Record<string, RawTopicLike>;
    readonly schedules?: Record<string, RawScheduleLike>;
    readonly childWorkflows?: Record<string, RawWorkflowLike>;
    readonly externalWorkflows?: Record<string, RawWorkflowLike>;
  };
}

interface RawWorkflowLike {
  readonly name?: string;
  readonly args?: StandardSchemaV1;
  readonly metadata?: StandardSchemaV1;
  readonly result?: StandardSchemaV1;
  readonly identity?: RawIdentityLike;
  readonly retention?: RetentionValue;
  readonly steps?: Record<string, RawStepLike>;
  readonly requests?: Record<string, RawRequestLike>;
  readonly queues?: Record<string, RawQueueLike>;
  readonly topics?: Record<string, RawTopicLike>;
  readonly schedules?: Record<string, RawScheduleLike>;
  readonly childWorkflows?: Record<string, RawWorkflowLike>;
  readonly externalWorkflows?: Record<string, RawWorkflowLike>;
}

/**
 * Walk registered top-level workflows plus standalone schedules and topics to
 * produce a normalized `StorageSchemaCatalog` for DDL provisioning, row
 * decoding, and introspection routing.
 */
export function buildStorageSchemaCatalog(
  workflows: Record<string, unknown>,
  options?: {
    readonly schedules?: Record<string, unknown>;
    readonly topics?: Record<string, unknown>;
  },
): StorageSchemaCatalog {
  const workflowsByName = new Map<string, RegisteredWorkflowMeta>();
  const workflowsBySlot = new Map<string, RegisteredWorkflowMeta>();
  const stepsByName = new Map<
    string,
    {
      name: string;
      workflowNames: Set<string>;
      argsSchema?: StandardSchemaV1;
      compensationResultSchema?: StandardSchemaV1;
      compensationChildSlots?: Record<string, RegisteredChildWorkflowMeta>;
      isCompensable: boolean;
    }
  >();
  const requestsByName = new Map<string, RegisteredRequestMeta>();
  const queuesByName = new Map<string, RegisteredQueueMeta>();
  const topicsByName = new Map<string, RegisteredTopicMeta>();
  const schedulesByName = new Map<string, RegisteredScheduleMeta>();

  const registerRequest = (req: RawRequestLike): void => {
    if (!req.name) return;
    const existing = requestsByName.get(req.name);
    requestsByName.set(req.name, {
      name: req.name,
      payloadSchema: req.payload ?? existing?.payloadSchema,
      responseSchema: req.response ?? existing?.responseSchema,
      errors: req.errors ?? existing?.errors,
      compensationResultSchema:
        req.compensation?.result ?? existing?.compensationResultSchema,
      compensationErrors:
        req.compensation?.errors ?? existing?.compensationErrors,
      isCompensable:
        Boolean(req.compensation !== undefined) || Boolean(existing?.isCompensable),
      retention: req.retention !== undefined ? req.retention : existing?.retention,
    });
  };

  const registerQueue = (q: RawQueueLike): void => {
    if (!q.name) return;
    const existing = queuesByName.get(q.name);
    queuesByName.set(q.name, {
      name: q.name,
      messageSchema: q.message ?? existing?.messageSchema,
      errors: q.errors ?? existing?.errors,
      defaultDelay:
        q.defaultDelay !== undefined ? q.defaultDelay : existing?.defaultDelay,
      defaultTtl: q.defaultTtl !== undefined ? q.defaultTtl : existing?.defaultTtl,
      retention: q.retention !== undefined ? q.retention : existing?.retention,
      deadLetterRetention:
        q.deadLetterRetention !== undefined
          ? q.deadLetterRetention
          : existing?.deadLetterRetention,
    });
  };

  const registerTopic = (t: RawTopicLike): void => {
    if (!t.name) return;
    const existing = topicsByName.get(t.name);
    topicsByName.set(t.name, {
      name: t.name,
      recordSchema: t.record ?? existing?.recordSchema,
      metadataSchema: t.metadata ?? existing?.metadataSchema,
      retention: t.retention !== undefined ? t.retention : existing?.retention,
    });
  };

  const visitWorkflow = (slot: string, wf: RawWorkflowLike, isRootSlot: boolean): void => {
    const wfName = wf.name ?? slot;
    const childSlots: Record<string, RegisteredChildWorkflowMeta> = {};
    const externalSlots: Record<string, string> = {};
    const compensableStepSlots: Record<string, string> = {};
    const compensableRequestSlots: Record<string, string> = {};

    const visitChildDependencies = (childRaw: RawWorkflowLike): void => {
      if (childRaw.steps) {
        for (const step of Object.values(childRaw.steps)) {
          if (step.name) {
            const existingStep = stepsByName.get(step.name);
            const wfSet = existingStep
              ? existingStep.workflowNames
              : new Set<string>();
            wfSet.add(wfName);
            const isComp =
              step.compensation !== undefined ||
              Boolean(existingStep?.isCompensable);
            const compChildSlots: Record<string, RegisteredChildWorkflowMeta> = {
              ...existingStep?.compensationChildSlots,
            };
            if (step.compensation?.childWorkflows) {
              for (const [cSlot, cRaw] of Object.entries(
                step.compensation.childWorkflows,
              )) {
                compChildSlots[cSlot] = {
                  slot: cSlot,
                  name: cRaw.name ?? cSlot,
                  argsSchema: cRaw.args,
                  metadataSchema: cRaw.metadata,
                  resultSchema: cRaw.result,
                };
                visitChildDependencies(cRaw);
              }
            }
            stepsByName.set(step.name, {
              name: step.name,
              workflowNames: wfSet,
              argsSchema: step.args ?? existingStep?.argsSchema,
              compensationResultSchema:
                step.compensation?.result ??
                existingStep?.compensationResultSchema,
              compensationChildSlots: compChildSlots,
              isCompensable: isComp,
            });
          }
          if (step.compensation?.requests) {
            for (const req of Object.values(step.compensation.requests)) {
              registerRequest(req);
            }
          }
          if (step.compensation?.queues) {
            for (const q of Object.values(step.compensation.queues)) {
              registerQueue(q);
            }
          }
          if (step.compensation?.topics) {
            for (const t of Object.values(step.compensation.topics)) {
              registerTopic(t);
            }
          }
          if (step.compensation?.schedules) {
            for (const s of Object.values(step.compensation.schedules)) {
              registerSchedule(s);
            }
          }
        }
      }
      if (childRaw.requests) {
        for (const req of Object.values(childRaw.requests)) {
          registerRequest(req);
        }
      }
      if (childRaw.queues) {
        for (const q of Object.values(childRaw.queues)) {
          registerQueue(q);
        }
      }
      if (childRaw.topics) {
        for (const t of Object.values(childRaw.topics)) {
          registerTopic(t);
        }
      }
      if (childRaw.schedules) {
        for (const s of Object.values(childRaw.schedules)) {
          registerSchedule(s);
        }
      }
      if (childRaw.externalWorkflows) {
        for (const [extSlot, extRaw] of Object.entries(
          childRaw.externalWorkflows,
        )) {
          const extName = extRaw.name ?? extSlot;
          if (!workflowsByName.has(extName)) {
            visitWorkflow(extSlot, extRaw, false);
          }
        }
      }
      if (childRaw.childWorkflows) {
        for (const nestedChild of Object.values(childRaw.childWorkflows)) {
          visitChildDependencies(nestedChild);
        }
      }
    };

    if (wf.childWorkflows) {
      for (const [childSlot, childRaw] of Object.entries(wf.childWorkflows)) {
        const childName = childRaw.name ?? childSlot;
        childSlots[childSlot] = {
          slot: childSlot,
          name: childName,
          argsSchema: childRaw.args,
          metadataSchema: childRaw.metadata,
          resultSchema: childRaw.result,
        };
        visitChildDependencies(childRaw);
      }
    }

    if (wf.externalWorkflows) {
      for (const [extSlot, extRaw] of Object.entries(wf.externalWorkflows)) {
        const extName = extRaw.name ?? extSlot;
        externalSlots[extSlot] = extName;
        if (!workflowsByName.has(extName)) {
          visitWorkflow(extSlot, extRaw, false);
        }
      }
    }

    if (wf.requests) {
      for (const [reqSlot, req] of Object.entries(wf.requests)) {
        registerRequest(req);
        if (req.name && req.compensation !== undefined) {
          compensableRequestSlots[reqSlot] = req.name;
        }
      }
    }

    if (wf.queues) {
      for (const q of Object.values(wf.queues)) {
        registerQueue(q);
      }
    }

    if (wf.topics) {
      for (const t of Object.values(wf.topics)) {
        registerTopic(t);
      }
    }

    if (wf.schedules) {
      for (const s of Object.values(wf.schedules)) {
        registerSchedule(s);
      }
    }

    if (wf.steps) {
      for (const [stepSlot, step] of Object.entries(wf.steps)) {
        if (step.name) {
          const existingStep = stepsByName.get(step.name);
          const wfSet = existingStep ? existingStep.workflowNames : new Set<string>();
          wfSet.add(wfName);
          const isComp =
            step.compensation !== undefined || Boolean(existingStep?.isCompensable);
          const compChildSlots: Record<string, RegisteredChildWorkflowMeta> = {
            ...existingStep?.compensationChildSlots,
          };
          if (step.compensation?.childWorkflows) {
            for (const [cSlot, cRaw] of Object.entries(
              step.compensation.childWorkflows,
            )) {
              compChildSlots[cSlot] = {
                slot: cSlot,
                name: cRaw.name ?? cSlot,
                argsSchema: cRaw.args,
                metadataSchema: cRaw.metadata,
                resultSchema: cRaw.result,
              };
              visitChildDependencies(cRaw);
            }
          }
          stepsByName.set(step.name, {
            name: step.name,
            workflowNames: wfSet,
            argsSchema: step.args ?? existingStep?.argsSchema,
            compensationResultSchema:
              step.compensation?.result ?? existingStep?.compensationResultSchema,
            compensationChildSlots: compChildSlots,
            isCompensable: isComp,
          });
          if (step.compensation !== undefined) {
            compensableStepSlots[stepSlot] = step.name;
          }
        }

        if (step.compensation?.requests) {
          for (const req of Object.values(step.compensation.requests)) {
            registerRequest(req);
          }
        }
        if (step.compensation?.queues) {
          for (const q of Object.values(step.compensation.queues)) {
            registerQueue(q);
          }
        }
        if (step.compensation?.topics) {
          for (const t of Object.values(step.compensation.topics)) {
            registerTopic(t);
          }
        }
        if (step.compensation?.schedules) {
          for (const s of Object.values(step.compensation.schedules)) {
            registerSchedule(s);
          }
        }
        if (step.compensation?.externalWorkflows) {
          for (const [extSlot, extRaw] of Object.entries(
            step.compensation.externalWorkflows,
          )) {
            const extName = extRaw.name ?? extSlot;
            if (!workflowsByName.has(extName)) {
              visitWorkflow(extSlot, extRaw, false);
            }
          }
        }
      }
    }

    const existing = workflowsByName.get(wfName);
    const meta: RegisteredWorkflowMeta = {
      slot: isRootSlot ? slot : (existing?.slot ?? slot),
      name: wfName,
      argsSchema: wf.args ?? existing?.argsSchema,
      metadataSchema: wf.metadata ?? existing?.metadataSchema,
      resultSchema: wf.result ?? existing?.resultSchema,
      identitySchema: wf.identity?.schema ?? existing?.identitySchema,
      deriveIdentity: wf.identity?.deriveIdentity ?? existing?.deriveIdentity,
      deriveIdempotencyKey:
        wf.identity?.deriveIdempotencyKey ?? existing?.deriveIdempotencyKey,
      retention: wf.retention !== undefined ? wf.retention : existing?.retention,
      childSlots: { ...existing?.childSlots, ...childSlots },
      externalSlots: { ...existing?.externalSlots, ...externalSlots },
      compensableStepSlots: {
        ...existing?.compensableStepSlots,
        ...compensableStepSlots,
      },
      compensableRequestSlots: {
        ...existing?.compensableRequestSlots,
        ...compensableRequestSlots,
      },
    };
    workflowsByName.set(wfName, meta);
    if (isRootSlot) {
      workflowsBySlot.set(slot, meta);
    }
  };

  const registerSchedule = (s: RawScheduleLike): void => {
    if (!s.name) return;
    const wfName = s.workflow?.name ?? "";
    if (s.workflow && wfName && !workflowsByName.has(wfName)) {
      visitWorkflow(wfName, s.workflow, false);
    }
    const existing = schedulesByName.get(s.name);
    schedulesByName.set(s.name, {
      name: s.name,
      workflowName: wfName || existing?.workflowName || "",
      paramsSchema: s.params ?? existing?.paramsSchema,
      metadataSchema: s.metadata ?? existing?.metadataSchema,
      identitySchema: s.identity?.schema ?? existing?.identitySchema,
      deriveIdentity: s.identity?.deriveIdentity ?? existing?.deriveIdentity,
      deriveIdempotencyKey:
        s.identity?.deriveIdempotencyKey ?? existing?.deriveIdempotencyKey,
      expression: s.expression ?? existing?.expression,
      timezone: s.timezone ?? existing?.timezone,
      retention: s.retention !== undefined ? s.retention : existing?.retention,
      start: s.start ?? existing?.start,
    });
  };

  for (const [slot, wfValue] of Object.entries(workflows)) {
    visitWorkflow(slot, wfValue as RawWorkflowLike, true);
  }

  if (options?.topics) {
    for (const t of Object.values(options.topics)) {
      registerTopic(t as RawTopicLike);
    }
  }

  if (options?.schedules) {
    for (const s of Object.values(options.schedules)) {
      registerSchedule(s as RawScheduleLike);
    }
  }

  const frozenSteps = new Map<string, RegisteredStepMeta>();
  for (const [k, v] of stepsByName.entries()) {
    frozenSteps.set(k, v);
  }

  return {
    workflowsByName,
    workflowsBySlot,
    stepsByName: frozenSteps,
    requestsByName,
    queuesByName,
    topicsByName,
    schedulesByName,
  };
}
