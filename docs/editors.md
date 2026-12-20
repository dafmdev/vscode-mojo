# Using `mojo-lsp-server` in Any Editor

Because all semantic intelligence (inlay hints, auto-imports, assists, code
lenses, semantic tokens, structural editing, formatting, semantic lints, and
compiler inspectors) lives in `mojo-lsp-server`, any LSP-capable editor gets the
same first-class Mojo development experience.

## Capabilities

- **Navigation & Hierarchies**: `definition`, `declaration`, `typeDefinition`,
  `implementation`, `references` (cross-file), `documentHighlight` (Read/Write),
  `callHierarchy`, `typeHierarchy`, `workspace/symbol`, `selectionRange`,
  `foldingRange`, `mojo/parentModule`, `mojo/relatedTests`.
- **Smart Completions**: auto-import with `additionalTextEdits`, keyword
  arguments (`arg=`), comptime parameters (`param=`), overload summaries,
  postfix snippets (`.print`, `.var`, `.comptime`, `.match`, `.guard`, `.move`,
  `.copy`, `.len`), dunder override snippets, and `completionItem/resolve`.
- **Assists & Refactorings**: auto-import quickfix, add missing `raises`,
  implement missing trait methods, generate `__init__`/`__copyinit__`/
  `__moveinit__`/`__deinit__`/`write_to`/`__eq__`, fill struct fields, add
  explicit inferred type, extract variable/`comptime`/function, inline variable,
  convert `if` ↔ Mojo 1.3 `guard`, flip `if`/`else`, and `source.organizeImports`.
- **Formatting, CodeLens & Semantic Linter**: `textDocument/formatting`,
  `textDocument/codeLens`, native `mojo-lint` diagnostics (opt-in via
  `--enable-lints` or `initializationOptions.lint.enable = true`).
- **Compiler Inspectors**: `mojo/viewParsedIR`, `mojo/viewSyntaxTree`,
  `mojo/viewComptimeExpansion`, `mojo/viewMemoryLayout`, `mojo/viewPackageGraph`,
  and `mojo/serverStatus`.

## Neovim (`vim.lsp.config`)

> Note: Pass `init_options = { lint = { enable = true } }` (safely ignored by
> older `mojo-lsp-server` builds) or add `"--enable-lints"` on newer builds.

```lua
vim.lsp.config("mojo", {
  cmd = { "mojo-lsp-server" },
  filetypes = { "mojo" },
  root_markers = { "pixi.toml", "mojoproject.toml", "pyproject.toml", ".git" },
  init_options = {
    lint = { enable = true },
  },
})
vim.lsp.enable("mojo")
```

## Zed (`settings.json`)

```json
{
  "lsp": {
    "mojo-lsp-server": {
      "binary": {
        "path": "mojo-lsp-server"
      },
      "initialization_options": {
        "lint": { "enable": true }
      }
    }
  }
}
```

## Helix (`languages.toml`)

```toml
[language-server.mojo-lsp-server]
command = "mojo-lsp-server"
args = ["--enable-lints"]

[[language]]
name = "mojo"
scope = "source.mojo"
file-types = ["mojo", "🔥"]
language-servers = ["mojo-lsp-server"]
auto-format = true
```

## Emacs (`eglot`)

```elisp
(with-eval-after-load 'eglot
  (add-to-list 'eglot-server-programs
               '(mojo-mode . ("mojo-lsp-server" "--enable-lints"))))
```
