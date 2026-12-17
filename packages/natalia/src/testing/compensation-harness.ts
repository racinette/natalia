import type {
  RawRuntimeStepDef,
  RawRuntimeWorkflowDef,
} from "../internal/saga-helpers";
import type {
  InferWorkflowChildren,
  InferWorkflowQueues,
  InferWorkflowRequests,
  InferWorkflowSteps,
  InferWorkflowTopics,
} from "../types";
import {
  launchRun,
  type ChildWorkflowMock,
  type RequestMock,
  type StepMock,
  type TestClockOptions,
  type TestHarnessOptions,
  type TestRunSpies,
} from "./harness";
import { encodeAndDecodeSchema } from "../internal/zod-schema";
import {
  PASSTHROUGH_SCHEMA,
  type InferOut,
  type SlotMap,
} from "./shared";

type CompensationOf<S> = S extends { readonly compensation: infer C } ? C : never;

type Deps<S> = {
  readonly steps: SlotMap<InferWorkflowSteps<CompensationOf<S>>>;
  readonly requests: SlotMap<InferWorkflowRequests<CompensationOf<S>>>;
  readonly childWorkflows: SlotMap<InferWorkflowChildren<CompensationOf<S>>>;
  readonly queues: SlotMap<InferWorkflowQueues<CompensationOf<S>>>;
  readonly topics: SlotMap<InferWorkflowTopics<CompensationOf<S>>>;
};

export interface CompensationTestHarnessOptions<S> {
  readonly steps?: { readonly [K in keyof Deps<S>["steps"]]?: StepMock<Deps<S>["steps"][K]> };
  readonly requests?: { readonly [K in keyof Deps<S>["requests"]]?: RequestMock<Deps<S>["requests"][K]> };
  readonly childWorkflows?: { readonly [K in keyof Deps<S>["childWorkflows"]]?: ChildWorkflowMock<Deps<S>["childWorkflows"][K]> };
  readonly clock?: Pick<TestClockOptions, "initialTime" | "maxAutoAdvances">;
}

/** The forward call the compensation is asked to undo. */
export type CompensationTestInfo<S> =
  | {
      readonly status: "completed";
      readonly result: S extends { readonly result: infer R } ? InferOut<R> : unknown;
    }
  /** The forward call never reported success; its remote effect is unknown. */
  | { readonly status: "cancelled" };

export interface CompensationTestInput<S> {
  readonly args: S extends { readonly args: infer A } ? InferOut<A> : unknown;
  readonly info: CompensationTestInfo<S>;
}

export interface CompensationTestOutcome<S>
  extends Pick<
    TestRunSpies<Deps<S>>,
    "steps" | "requests" | "childWorkflows" | "queues" | "topics"
  > {
  /** What `undo` returned, decoded through the compensation's `result` schema. */
  readonly result: CompensationOf<S> extends { readonly result: infer R }
    ? InferOut<R>
    : unknown;
}

export interface CompensationTestHarness<S> {
  /** Run the step's `undo` once for the given forward call. */
  run(input: CompensationTestInput<S>): Promise<CompensationTestOutcome<S>>;
}

const TARGET_SLOT = "__nataliaCompensationTarget";

/**
 * Create a harness that runs a step's `undo` in isolation.
 *
 * `undo` runs for real with the `args` and `info` you supply; the steps,
 * requests, and child workflows it calls must be mocked.
 */
export function createCompensationTestHarness<
  S extends { readonly name: string; readonly compensation: object },
>(
  step: S,
  options: CompensationTestHarnessOptions<S> = {},
): CompensationTestHarness<S> {
  const stepDef = step as unknown as RawRuntimeStepDef;
  const compDef = stepDef.compensation;
  if (!compDef) {
    throw new Error(`Step "${stepDef.name}" does not define a compensation`);
  }

  return {
    async run(input) {
      let undoResult: { readonly value: unknown } | null = null;

      const synthetic: RawRuntimeWorkflowDef = {
        name: `${stepDef.name}.compensation-test`,
        args: stepDef.args,
        metadata: PASSTHROUGH_SCHEMA,
        result: PASSTHROUGH_SCHEMA,
        errors: { Rollback: true },
        steps: { ...compDef.steps, [TARGET_SLOT]: stepDef },
        requests: compDef.requests,
        childWorkflows: compDef.childWorkflows,
        queues: compDef.queues,
        topics: compDef.topics,
        async execute(rawCtx) {
          const ctx = rawCtx as {
            readonly args: unknown;
            readonly steps: Record<
              string,
              (args: unknown, opts?: unknown) => Promise<unknown>
            >;
            readonly errors: Record<string, (message: string) => Error>;
          };
          const call = ctx.steps[TARGET_SLOT];
          if (!call) throw new Error("compensation target step is missing");
          if (input.info.status === "completed") {
            await call(ctx.args);
            throw (
              ctx.errors.Rollback?.("roll back the forward step") ??
              new Error("unreachable")
            );
          }
          // The forward attempt fails, which triggers the compensation eagerly.
          await call(ctx.args, { timeout: { maxAttempts: 1 } });
          return null;
        },
      };

      const forward = input.info;
      const harnessOptions = {
        ...options,
        steps: {
          ...options.steps,
          [TARGET_SLOT]: {
            execute: () => {
              if (forward.status === "completed") return forward.result;
              throw new Error("forward step attempt failed (compensation test)");
            },
          },
        },
      } as unknown as TestHarnessOptions<RawRuntimeWorkflowDef>;

      const run = await launchRun(
        synthetic,
        harnessOptions,
        "auto",
        { kind: "start", args: input.args },
        (mocked) => {
          const { [TARGET_SLOT]: target, ...deps } = mocked.steps ?? {};
          if (!target) return mocked;
          return {
            ...mocked,
            steps: {
              ...deps,
              [TARGET_SLOT]: {
                ...target,
                compensation: {
                  ...compDef,
                  steps: deps,
                  childWorkflows: mocked.childWorkflows,
                  undo: async (ctx) => {
                    const value = await compDef.undo(ctx);
                    undoResult = { value };
                    return value;
                  },
                },
              },
            },
          };
        },
      );
      await run.wait();

      const captured = undoResult as { readonly value: unknown } | null;
      if (!captured) {
        throw new Error(
          `The compensation of step "${stepDef.name}" did not complete`,
        );
      }
      const decodedResult = encodeAndDecodeSchema(
        compDef.result,
        captured.value,
        `${stepDef.name}.compensation.result`,
      ).decoded;
      const spies = run as unknown as CompensationTestOutcome<S>;
      return {
        result: decodedResult as CompensationTestOutcome<S>["result"],
        steps: spies.steps,
        requests: spies.requests,
        childWorkflows: spies.childWorkflows,
        queues: spies.queues,
        topics: spies.topics,
      };
    },
  };
}
