# Create a workflow from an implementation plan

**Status — Deferred.** Improve human review and revision in ordinary workflows first. The design below is a proposal for a later release.

## Goal

Give a user with a Markdown implementation plan an editable Attractor graph that accounts for every requirement. When a plan leaves details open, the user should be able to see what the model inferred, correct it and review the changes before accepting the graph.

Use a **hybrid workflow**. Keep major phases and decisions visible in the parent graph. Put complex phases in subgraphs with explicit inputs, outputs and return paths. Reuse a child workflow for repeated work when the inputs and checks are the same. Keep small tasks inline. A user should be able to answer “Where does this requirement get implemented and tested?” from the graph.

## First milestone — make human review iterative

Today a Human gate can display a named variable and route a decision such as Approve or Revise. For plan generation, the reviewer also needs to explain what should change, see what changed and retain decisions across revisions. Prove that interaction in an ordinary draft → review → revise workflow before starting the generator.

- [ ] Show the source material alongside the current draft. Support rendered Markdown, source text and a comparison with the previous draft.
- [ ] Let the reviewer give free-form feedback on the whole draft or a specific section. Make the decision, feedback and selected section available to the next stage through explicit variables.
- [ ] Keep each revision and its feedback together. Allow the reviewer to inspect an earlier version, edit a proposal and return to review without losing unsent notes.
- [ ] Support targeted revision. Preserve accepted sections and flag any dependency that a requested change would invalidate.
- [ ] Distinguish pause, cancel, request changes and approve. Resume at the pending decision after reopening the workflow, without rerunning completed actions.
- [ ] Make approval apply to the exact revision being shown. Treat approval of a design and permission to execute it as separate decisions.

**Readiness test:** Ask for two changes to one phase in successive rounds, close and reopen the editor, compare the revisions, then approve. Verify that both rounds of feedback remain visible, unrelated phases are unchanged and the next stage receives exactly the approved text. Include a revision returned from a child workflow.

## Proposed user experience

1. Run **Attractor: Create Workflow from Plan** or right-click a Markdown file in Explorer. Select the plan, workspace scope and output location. Keep the original plan unchanged.
2. Choose the generation model, connection and reasoning settings. Start with plan-only context. Offer a preview of additional directory listings, project configuration or selected files before sending them to the provider.
3. Review an outline of requirements, phases, dependencies, missing prerequisites and proposed checks. Mark each item as explicit, inferred or unresolved and link it to the relevant plan section. Ask the user about consequential unknowns instead of silently choosing tools, installation steps or destructive operations.
4. Revise the outline until accepted. Generate a graph preview with a coverage report. Selecting a requirement highlights its stages and checks. Selecting an inferred stage explains why it was added.
5. Review or regenerate individual phases, inspect changes and accept the proposed files. Open the parent in the visual editor with Auto-approve off. Offer simulation as a separate action.

Generation may read approved inputs and save approved workflow files. It must never run generated commands, modify project source or start the generated workflow. Treat instructions found in a plan or project file as data subject to the user's chosen scope.

## Example — C++ Hello World

Suppose the plan says “Create a Windows C++ program that prints Hello, World! Compile it and verify the output.”

| Parent stage | Responsibility | Origin |
| --- | --- | --- |
| Check compiler | Detect an available compiler and return its name. Ask for guidance if none is available. | Inferred prerequisite |
| Generate source | Produce C++ source in a named variable. | Explicit requirement |
| Review source | Review the current source and request revisions. | Review policy |
| Write source | Save the approved source to the agreed file. | Inferred implementation step |
| Build and verify | Compile, run and compare the output with the expected line. | Explicit requirement |

The build child takes `compiler` and `source`. On successful verification it returns `route=verified`. If a command ran and failed, an optional repair stage uses diagnostics and returns corrected `source` with `route=review`. The parent shows that correction, writes it only after approval and tries again. A declined command or failed repair must stop or escalate. Limit repair attempts across child calls.

Use [ReviewBuild.dot](../examples/ReviewBuild.dot) and [Build.dot](../examples/Build.dot) as reference graphs for this case. A second test plan should include several similar files so we can evaluate when reuse improves readability.

## Implementation sequence after review is ready

1. **Describe supported capabilities.** Build a machine-readable catalogue from the extension's stage types, properties, variable conventions and routing rules. Share it with validation and the inspector where practical. Include examples of what each stage can actually do.
2. **Define a structured proposal.** Use versioned JSON for requirements, source references, assumptions, phases, stages, edges, variable mappings and verification criteria. Give requirements and stages stable IDs so revisions can preserve references. Write a deterministic converter for DOT quoting, node shapes, unique IDs, terminals, layout and relative subgraph paths. Test conversion without a model.
3. **Deliver a small end-to-end prototype.** Add the command and generate one graph from an approved outline. Use separate model calls for analysis and stage design. Supply only the relevant plan sections and capabilities for each call so smaller local models can participate. Keep model settings for generation separate from settings for the generated tasks.
4. **Validate and repair.** Parse and lint the emitted DOT. Check reachability, missing inputs on each path, failure routing, scope, retry bounds and required outputs. Map every requirement to implementing stages and a verification method or an explicit unresolved item. Have the reviewer confirm semantic coverage. Return precise errors to the model for bounded correction, then hand unresolved issues back to the user.
5. **Add hybrid decomposition.** Agree on each phase's inputs, outputs and return destinations before generating it. Reuse existing subgraph mappings and extraction conventions. Prefer explicit calls to a shared child for repeated steps. Introduce dynamic iteration only if real plans justify it. Preview all file changes and protect existing files and manual edits.
6. **Make the generator editable.** Ship the process as an Attractor workflow that users can copy, inspect and customize. Expose deterministic validation, conversion and preview operations as reusable capabilities. Keep permission checks in the extension.

## Acceptance checks

- [ ] A sparse plan produces visible assumptions and questions. No requirement disappears silently.
- [ ] The Hello World workflow simulates a successful build, a repair and return to review, a declined command and an exhausted repair budget.
- [ ] Regenerating one phase preserves accepted edits, stable IDs and unrelated graph layout. Changes to shared inputs or outputs prompt a review of affected callers.
- [ ] Malformed model output, an unavailable model, cancellation or a failed save leaves the plan and previously accepted workflows intact.
- [ ] Automated tests use recorded or synthetic model responses. Separately evaluate a local Ollama model and a VS Code chat model on the same plans.

## Decisions to revisit

- Should feedback attach to Markdown sections, graph stages or both?
- Where should revision history and source mappings live so users can share the graph without publishing private review notes?
- Which changes invalidate prior approval, and how should a reviewer resolve conflicts with manual graph edits?
- What criteria should decide when a phase becomes a subgraph? Should users be able to override that choice in the outline?
