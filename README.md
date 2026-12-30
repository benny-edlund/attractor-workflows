# Attractor Workflows for VS Code

Edit and run DOT workflows using the [StrongDM Attractor specification](https://github.com/strongdm/attractor/blob/main/attractor-spec.md).

## Install and open

1. In VS Code 1.96 or later, open the Command Palette and choose **Extensions: Install from VSIX…**. Select the supplied VSIX.
2. Run **Attractor: New Workflow** or open [the draft review example](examples/draft-review.attractor.dot).
3. Choose **More actions → Simulate workflow** and select **Approve** or **Revise** at the review stage. Follow the highlighted stages and the **Run log**.

Files ending in .dot open in the graph editor by default. **DOT source** opens a side-by-side text editor.

## Edit a graph

- Use **Add stage** to insert a stage and **Connect** to select a source and destination. Select a stage, transition, or **Workflow** to edit its properties. Text updates the DOT document after a short pause. Dropdown choices and attribute additions or removals apply immediately.
- Edit edge labels, conditions, and weights in the transition inspector. Use **Add attribute** for settings such as model selectors, retries, or custom handler attributes.
- Drag to position a stage. **Auto-position** clears its saved position. Manual placements use the DOT attributes ui.x and ui.y. These attributes are safe to commit with the workflow.
- Use **Workflow** to edit graph-level properties. **Checks** lists diagnostics and takes you to the relevant graph element. VS Code also lists them in **Problems**.

Use **Undo** and **Redo** to step through document edits. Save with **Ctrl+S** or enable VS Code Auto Save. When Local History is enabled, use the file's **Timeline** to restore earlier saved versions. The editor preserves source outside edited statements. Editing or removing part of a chained transition expands its statement into individual transitions. Removing an attribute from a block can reformat that block.

## Run a workflow

### Choose run approvals

The selector beside **Run** defaults to **Ask first**. Select **Auto-approve** for a workflow you trust. The highlighted setting applies to live runs and resumed live runs of this graph. It stays selected for repeat runs in this editor until you change the DOT or reopen the editor. It is never stored in the workflow. The Run log records the mode. Simulation still skips shell commands and project writes.

**Auto-approve** skips prompts for shell commands declared in the open graph and replacements at configured paths for Write file, Edit file and model output. This includes commands that build or run generated code, and their inputs may change each run. Shell commands can affect your entire system. Review commands and the files they execute before enabling this option.

The parent approval mode applies throughout nested Subgraph and Manager calls to saved DOT files. Review those files before selecting Auto-approve. A child changed or unavailable at run start falls back to Ask first for that branch. Human gates, deletion, environment sharing, runtime-selected replacement paths and generated commands retain their normal approvals. Workspace trust, file scope, unsaved edits and **Fail if file exists** still apply.

### Arrange nodes and edges

Use **Select area** or hold **Shift** and drag a rectangle across stages. Every stage touched by the rectangle is selected. Escape cancels the drag. Regular dragging on empty space still pans.

Right-click a selected stage in a group to **Delete**, **Copy** or **Save as**. Delete removes all incident edges. Copy includes the selected nodes and only edges between them. Paste on empty canvas to duplicate the group with fresh IDs.

**Save as** extracts the selection into a new DOT file inside the workspace. Choose a new filename. The editor replaces the selection with a Subgraph stage and reconnects the surrounding edges. Double-click that stage to open the child. Save the edited parent as usual. Cancelling leaves the graph untouched. Start and End stay in the parent even if selected. The group needs incoming and outgoing connections. Retry targets cannot cross the selection boundary.

The child keeps the original conditions and adds a Set variable stage for each return destination. The parent tests the returned route on its outgoing edges. Multiple entry points use an entry value on each incoming edge. The editor infers mappings from named variables, templates and conditions. Inspect these mappings for custom handlers or implicit dependencies. Branch-specific values are transferred when present, and the return route is required. Extracted groups with model, review, write or nested workflow stages carry the latest model response across the boundary so a parent review can show a child's correction.

Right-click a stage, choose **Connect**, then click the destination stage. Use **Cancel connection** in the toolbar to exit without creating an edge.

Double-click empty canvas space to clear the selection and return to workflow properties.

Right-click a stage and choose **Copy** to copy its DOT declaration. Choose **Paste** on a stage or empty canvas to insert one node near the view center. Attractor keeps the settings, assigns a free ID and selects the new stage. Connections are not copied. Right-click a stage or connection and choose **Delete** to remove it. Deleting a stage removes its incident edges. Use VS Code Undo to restore the edit.

Roll the mouse wheel over the canvas to zoom around the pointer. Hold **Shift** while scrolling to move vertically or **Ctrl** to move horizontally. The **+** and **−** buttons zoom around the center of the view.

Attractor remembers your zoom and view center for each graph in local VS Code storage. A new graph opens fitted to the available space. Drag empty canvas to pan in either direction. **Fit** clears the saved view and restores automatic fitting. Select a stage and click **Frame** to center just that stage without changing zoom. The DOT file is unchanged by view adjustments.

**Add stage** selects the new node and places it near the center of the current view, leaving space around existing nodes when possible. The position is stored in ui.x and ui.y, which can be negative if you pan left or up.

New workflows flow from top to bottom. Existing DOT files keep their rankdir and saved positions. **↓ Layout** switches to top-to-bottom layout and clears manual stage positions in one undoable edit.

Select an edge to show two circular handles. Drag either handle along the stage border or around a corner. Attractor stores each pinned side and fraction as ui.source or ui.target on that edge. **Auto-connect** in transition properties restores automatic spacing at both ends. The line stops at the base of the arrow and its tip touches the target stage.

### Run another DOT file

Choose **+ Add stage → Subgraph** and click **Browse…** in stage properties. Select a saved DOT file inside the workspace. The graph file field stores a path relative to the parent. **Open graph** or double-click the node to edit the child. Save the child before running the parent.

Connect the stage as usual. The parent waits for the child and propagates failures. A transition with `condition="outcome=fail"` can handle the failure. The parent Run log shows the child's stage activity. Each child has its own context, goal, model settings and stage logs. Simulating the parent also simulates the child. Running a child independently uses its own approval selector.

Use **+ Add input** to pass a parent variable to the child and **+ Add output** to bring a child result back. Enter names without template syntax. Leave the destination blank to reuse the source name. Only mapped variables cross the boundary. A missing variable fails the call. For example, `inputs="plan=spec"` lets the child reference the parent's plan as `${context.spec}`. With `outputs="compiler"`, subsequent parent stages can use `${context.compiler}`.

To route a handled build failure, use Set variable stages in the child to set `route` to `review` after repair or `verified` after verification. Connect both to End. Return `outputs="source,route"` and use `context.route=review` and `context.route=verified` on the parent edges. A failed child returns no mapped outputs.

On a Human gate, set `review_variable="source"` to review the current source, including changes from a child. Choose Source code for `output_format` to preserve formatting. A missing or empty review variable fails the gate. Leave the field blank to use the latest model response.

The Subgraph stage is an Attractor Workflows extension. The existing Manager stage remains available for supervisory loops.

```dot
check [shape=doubleoctagon, label="Validate environment",
       graph_file="CheckCompiler.dot", outputs="compiler"]
```

See examples/BuildWithSubgraph.dot, CheckCompiler.dot and implementation_plan.md. Keep the three files together in a project folder.

### Build a Windows application

Place examples/BuildHelloWorld.dot beside your approved implementation_plan.md and open the DOT file in a trusted VS Code workspace. Use **More actions → Simulate workflow** to preview the MinGW branch with placeholder data. **Run** requires the selected model (default qwen3.5:4b) and a working cl.exe or g++.exe on the extension host's PATH. For MSVC, start VS Code from a Developer Command Prompt with its compiler environment initialized.

The graph probes compilation and linking, reads the plan, generates C++14, and pauses for source review. Inspect the entire program before approval. It will write HelloWorld.cpp, build HelloWorld.exe, then execute it on your computer and check the output and exit code. Use a dedicated directory because compiler commands can replace build artifacts. Build and runtime errors go to a repair task and return to review. Stop run ends the loop.

### Configure a model task

**Model connection** inherits the graph setting and defaults to VS Code. Select **Ollama** to send the stage prompt and history directly to the selected server. Set **Model ID** to a model installed on that server or inherit the graph's llm_model.

In VS Code Settings, search for **Attractor: Default Ollama URL** (`attractor.defaultOllamaURL`). The initial value is `http://127.0.0.1:11434` on the extension host. Enter a trusted HTTP or HTTPS base URL. A reverse proxy path is supported. Omit credentials, query strings and fragments. The model task's **Ollama URL** overrides the graph's optional `ollama_url`, which overrides the extension setting. Clear the field to inherit again. The inherited address appears as placeholder text and is never copied into the DOT file automatically.

**Reasoning** accepts Inherit, Model default, Off, On, Low, Medium, High and Max. Ollama checks advertised model support before sending a prompt. For qwen3.5:4b use On or Off. The installed Ollama VS Code provider uses global thinking settings, so choose Ollama for per-stage reasoning. Other VS Code providers may ignore or reject modelOptions. Requested options appear in the Run log.

**Generation settings** includes temperature (0–2), top_p (0–1), top_k, max_tokens, seed and num_ctx. Blank values inherit graph settings or provider defaults. Ollama receives max_tokens as num_predict. Keep enough output tokens for both thinking and the final answer. A response cut short by the local token limit fails the stage to avoid writing an incomplete file.

```dot
generate [shape=box, model_connection="ollama", llm_model="qwen3.5:4b",
          reasoning_effort="off", temperature=0.2, max_tokens=2048,
          prompt="Generate C++14 code for $goal"]
```

### Pass values between stages

Set **output variable** to a name such as `source` and reference it as `${context.source}` in prompts, file paths, content, search or replacement text, Set variable values and shell input. Use `condition="context.compiler=cl.exe"` on an edge. Open **Context** beside **Stage log** to inspect current values. Names are case-sensitive. Expansion happens once, and missing variables fail the stage. Checkpoints preserve variables. Logs, checkpoints and model context can contain file contents. Keep secrets out of workflows.

Supported templates include `${goal}`, `$goal`, `${workspaceFolder}`, `${workspaceFolderBasename}`, `${graphDir}`, `${fileDirname}`, `${file}`, `${stageDir}`, `${pathSeparator}` and `${env:NAME}`. Environment access requires explicit approval in live runs. Simulation uses placeholders.

On model tasks, **Input** defaults to **Prompt & context** (`prompt_only=false`), which includes context according to workflow fidelity. **Prompt** (`prompt_only=true`) omits automatic conversation history, workflow context and reviewed text. Both expand variables in the prompt.

Model tasks save the full response to their output variable. **Source code** strips an enclosing Markdown code fence for review and reuse while Stage log preserves the original response.

### File stages

Set **Workspace root** in graph properties with **Choose folder** or enter a path like `${workspaceFolder}/HelloWorld`. File operations default to the graph directory. Relative roots start at the workspace folder. Use **Create directory** for missing parents. Parent traversal, linked paths, dot-prefixed entries and changes to workflow or workspace definition files are blocked. Use local, saved UTF-8 files.

| Stage | DOT type | Settings and result |
| --- | --- | --- |
| Set variable | variable.set | Store value in output_variable |
| Read file | file.read | Read path as UTF-8 up to 1 MiB |
| Write file | file.write | Save content or latest model result to output_file, return path. Set overwrite="never" to reject existing files |
| Search files | file.search | Find literal search text under path, return filename, line number and line |
| List directory | directory.list | List relative names under path |
| Create directory | directory.create | Create path and missing parents, return path |
| Edit file | file.edit | Replace a unique literal search match using the run approval mode |
| Delete file | file.delete | Confirm moving one regular file to trash |

Search and list default to the scope root. Both accept recursive and include/exclude glob patterns with *, ** and ?. Search recurses by default and skips binary files and files over 1 MiB. Listing defaults to one level. Traversal is bounded to 5,000 entries, 32 MiB scanned and 200,000 result characters.

### Shell results

An explicit workspace_root sets the working directory. **Shell commands can access resources beyond that directory.** Commands stay literal. Use tool_input="${context.source}" to pass a value through ATTRACTOR_INPUT as data. Shell output_variable receives stdout with trailing whitespace removed. Use simulated_output to choose a branch in simulation.

The latest shell result is available as `${context.tool.stdout}`, `${context.tool.stderr}`, and `${context.tool.exit_code}`. For a repair edge, use `condition="outcome=fail && context.tool.executed=true"` so declining a command stops execution. Stage log shows stdout, stderr and exit code.

### Save a response to a file

For a review workflow, connect **Approve** to a **Write file** stage. Set **output file** to a filename such as implementation_plan.md. The stage saves the latest full model response verbatim, including any Markdown formatting, beside the DOT file. A revision that returns to review replaces the initial draft as the source. In DOT, use shape=note and output_file="implementation_plan.md".

To save a model's own response immediately, set **output file** on the model task itself. A prompt alone only produces text. Live runs use the selected approval mode and report the path or failure in the logs. Simulation skips file export.

### Review a plan

The review dialog renders Markdown locally with markdown-it 15.2.2. Headings, lists, tables and code blocks are formatted for reading. Raw HTML stays visible as text and images show their descriptions. The Stage log, file export and subsequent stages retain the original response.

Select a model task to open **Stage log** beside **Run log**. The newest visit opens first. Its input includes the rendered prompt and any prior conversation sent to the model. The output appears as the provider streams text. Scroll up to pause following the response. Expand an older entry to read that visit. Select any other node with **Stage log** open to inspect its history.

Starting with 0.1.3, each visited node has a JSON file beside the workflow. For example, the draft stage in Review.dot uses .logs/Review.dot/draft.json. Names that could collide on Windows have a hash suffix. The file lists visits and retry attempts newest first, including simulation runs, failures and cancellations. The editor shows live output while the attempt runs and writes the complete transcript when the attempt ends. Logs can contain prompts, model responses, workflow context and command output. Keep .logs out of source control if these should stay local.

When you reach **Review plan**, the graph editor shows the complete response from **Draft plan** above the stage choices. Scroll or copy the text before choosing **Approve** or **Revise**. The next model stage after a human gate receives the complete reviewed response. Each revision appears in the same review window when the workflow loops back.

**Run** uses an available VS Code chat model. The VS Code Language Model API requires a model provider and user consent before it makes models available to extensions. If VS Code returns no models, sign in to a provider such as GitHub Copilot Chat and make sure its models are available in the current VS Code window. **More actions → Simulate workflow** returns fixed responses for model stages and simulates shell stages. Human gates still ask for a choice. Simulated responses work for exercising the graph and its routing.

**Run options → Run with VS Code models** uses the chat models available in your VS Code installation. It requires a trusted workspace and an available model. Optional llm_provider and llm_model attributes match the VS Code model vendor and the model ID or family. When omitted, the runner uses the first available model. The backend forwards stage prompts and context to the selected model and supports full-fidelity conversation history. Reasoning effort is resolved from the DOT configuration and exposed to custom backends. The VS Code adapter uses the model's own reasoning defaults.

Live shell stages use the selected approval mode and run in the workspace or workflow directory. They receive an ATTRACTOR_STAGE_DIR environment variable and may write status.json there to return a structured outcome.

**Run options → Reveal run files** opens the run directory. It contains stage statuses, model prompts and responses, and the checkpoint. **Resume checkpoint…** accepts the checkpoint.json of an interrupted run with identical DOT source and resumes with the original mode. Work in the stage that was active when the run stopped can execute again.

Parallel branches are configured with a shared fan-in. The manager adapter can launch a child DOT in the same workspace, observe its stage events and pass a configured steering instruction to its next model request. The runner treats unreachable stages as warnings so a graph can be edited and exercised while stages are still being connected.

## Develop

Run the dependency-free regression tests from this folder with Node.js 22 or later.

    node --test

Build the installable VSIX in `dist/` with PowerShell 7.

    pwsh -NoProfile -File scripts/package.ps1

GitHub Actions tests branch pushes and pull requests on Windows and Linux and uploads a VSIX artifact. Pushing a tag alone does not publish a release.

### Publish a release

1. Commit and push the desired version in `package.json`.
2. Open **Releases → Draft a new release** on GitHub. Select an existing tag or create one on the desired commit. Use `v` followed by the package version, for example `v0.3.8`.
3. Enter the title and notes, then click **Publish release**. Publishing a prerelease works too. Saving a draft does not start the build.
4. After the tagged source passes both test jobs, Actions attaches the VSIX to that release. Existing assets and release notes are preserved.

For a published release whose tag predates this workflow, open **Actions → Test and release → Run workflow**, choose `main`, and enter the release tag in `release_tag`. This rebuilds the tagged source and attaches a missing VSIX. Leave the field blank for a test build only.

To run the source in a VS Code Extension Development Host, use the CLI from this folder.

    code --extensionDevelopmentPath .

Other VS Code extensions can activate attractor-local.attractor-workflows and call its exported registerHandler, registerTransform and registerLintRule functions. A custom handler receives an artifact store whose store, retrieve and remove methods persist JSON data within the run. The standalone runner in src/runner.js accepts an injected model backend, interviewer, shell runner, child runner and event observer.

The extension implements the DOT pipeline and uses a pluggable backend, as allowed by the upstream repository. The supplied model adapter performs chat requests. The repository’s separate provider SDK and autonomous coding-agent loop are outside this adapter. [StrongDM Attractor repository](https://github.com/strongdm/attractor)
