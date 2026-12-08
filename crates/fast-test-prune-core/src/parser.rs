//! AST-based import/export extraction on top of `oxc`. Port of
//! `src/core/parser.ts` (`parseModule`).
//!
//! Extracts:
//!   - static `import` (side-effect, default, named, namespace)
//!   - dynamic `import()`
//!   - `vi.mock` / `vi.importActual` / `jest.mock` / `jest.doMock`
//!   - `export * from` and `export * as ns from`
//!   - `export { a as b } from`
//!   - the module's own exported symbol set (including 'default')
//!
//! Never fails: unparsable modules yield no edges (callers fail open).

use std::collections::{BTreeSet, HashMap, HashSet};

use oxc_ast::ast::{
    Argument, ArrayPattern, ArrayPatternElement, BindingPattern, CallExpression, Declaration,
    Expression, ImportDeclarationSpecifier, ImportExpression, ImportOrExportKind, ModuleExportName,
    ObjectPattern, Statement, StringLiteral,
};
use oxc_ast_visit::{walk, Visit};
use oxc_parser::Parser;
use oxc_span::SourceType;

use crate::types::{EdgeKind, Names, ParsedImportOutput, ParsedModuleOutput};

const MOCK_OBJECTS: [&str; 2] = ["vi", "jest"];
const MOCK_METHODS: [&str; 5] = ["mock", "doMock", "importActual", "importMock", "requireActual"];

const PRUNE_WATCH_MARKER: &str = "@prune-watch";

/// Tokenize one comment body for `@prune-watch` annotations (JSdoc-style
/// continuation lines start with `*`, which is stripped first).
fn collect_watch_globs(body: &str, globs: &mut Vec<String>, seen: &mut HashSet<String>) {
    let trimmed = body.trim_start();
    let body = trimmed.strip_prefix('*').map(str::trim_start).unwrap_or(trimmed);
    for segment in body.split(PRUNE_WATCH_MARKER).skip(1) {
        for token in segment.split(|c: char| c.is_whitespace() || c == ',') {
            if !token.is_empty() && seen.insert(token.to_string()) {
                globs.push(token.to_string());
            }
        }
    }
}

/**
 * Extract self-declared `// @prune-watch <glob...>` annotations from the file
 * header: the run of line/block comments (and blank lines) at the very top of
 * the file, before the first statement. Globs are space- or comma-separated,
 * may span multiple annotation lines, and are deduplicated in first-seen
 * order. Extraction is purely textual (no AST), so it works even on files the
 * parser cannot handle. Kept algorithm-identical to the TS port
 * (`extractWatchGlobs` in src/core/parser.ts).
 */
pub fn extract_watch_globs(content: &str) -> Vec<String> {
    let mut globs: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut in_block = false;
    for (index, raw_line) in content.lines().enumerate() {
        let line = raw_line.trim();
        if index == 0 && line.starts_with("#!") {
            continue;
        }
        if in_block {
            match line.find("*/") {
                Some(end) => {
                    collect_watch_globs(&line[..end], &mut globs, &mut seen);
                    in_block = false;
                }
                None => collect_watch_globs(line, &mut globs, &mut seen),
            }
            continue;
        }
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("//") {
            collect_watch_globs(rest, &mut globs, &mut seen);
            continue;
        }
        if let Some(rest) = line.strip_prefix("/*") {
            match rest.find("*/") {
                Some(end) => collect_watch_globs(&rest[..end], &mut globs, &mut seen),
                None => {
                    collect_watch_globs(rest, &mut globs, &mut seen);
                    in_block = true;
                }
            }
            continue;
        }
        // First non-comment, non-blank line ends the header.
        break;
    }
    globs
}

/// JSStr values are only `&str`-convertible when free of lone surrogates;
/// fall back to the (lossy) Display for the pathological case.
fn string_literal_value(lit: &StringLiteral) -> String {
    lit.value
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| lit.value.display().to_string())
}

/// Identifier or string-literal module export name (`a`, `'a-b'`).
fn module_export_name(node: &ModuleExportName) -> String {
    match node {
        ModuleExportName::IdentifierName(id) => id.name.to_string(),
        ModuleExportName::IdentifierReference(id) => id.name.to_string(),
        ModuleExportName::StringLiteral(lit) => string_literal_value(lit),
    }
}

fn collect_object_pattern_names(pattern: &ObjectPattern, out: &mut BTreeSet<String>) {
    for prop in &pattern.properties {
        collect_pattern_names(&prop.value, out);
    }
    if let Some(rest) = &pattern.rest {
        collect_pattern_names(&rest.argument, out);
    }
}

fn collect_array_pattern_names(pattern: &ArrayPattern, out: &mut BTreeSet<String>) {
    for element in &pattern.elements {
        match element {
            ArrayPatternElement::Elision(_) => {}
            ArrayPatternElement::BindingIdentifier(id) => {
                out.insert(id.name.to_string());
            }
            ArrayPatternElement::ObjectPattern(obj) => collect_object_pattern_names(obj, out),
            ArrayPatternElement::ArrayPattern(arr) => collect_array_pattern_names(arr, out),
            ArrayPatternElement::AssignmentPattern(assign) => {
                collect_pattern_names(&assign.left, out);
            }
        }
    }
    if let Some(rest) = &pattern.rest {
        collect_pattern_names(&rest.argument, out);
    }
}

fn collect_pattern_names(pattern: &BindingPattern, out: &mut BTreeSet<String>) {
    match pattern {
        BindingPattern::BindingIdentifier(id) => {
            out.insert(id.name.to_string());
        }
        BindingPattern::ObjectPattern(obj) => collect_object_pattern_names(obj, out),
        BindingPattern::ArrayPattern(arr) => collect_array_pattern_names(arr, out),
        BindingPattern::AssignmentPattern(assign) => {
            collect_pattern_names(&assign.left, out);
        }
    }
}

fn collect_declaration_names(declaration: &Declaration, out: &mut BTreeSet<String>) {
    match declaration {
        Declaration::FunctionDeclaration(decl) => {
            if let Some(id) = &decl.id {
                out.insert(id.name.to_string());
            }
        }
        Declaration::ClassDeclaration(decl) => {
            if let Some(id) = &decl.id {
                out.insert(id.name.to_string());
            }
        }
        Declaration::TSInterfaceDeclaration(decl) => {
            out.insert(decl.id.name.to_string());
        }
        Declaration::TSTypeAliasDeclaration(decl) => {
            out.insert(decl.id.name.to_string());
        }
        Declaration::TSEnumDeclaration(decl) => {
            out.insert(decl.id.name.to_string());
        }
        Declaration::TSNamespaceDeclaration(decl) => {
            out.insert(decl.id.name.to_string());
        }
        Declaration::VariableDeclaration(decl) => {
            for declarator in &decl.declarations {
                collect_pattern_names(&declarator.id, out);
            }
        }
        // `declare module 'name'` (TSExternalModuleDeclaration) string-literal
        // ids and TSGlobalDeclaration carry no exported symbol.
        _ => {}
    }
}

/// Whole-AST walk for dynamic `import()` and `vi.mock()`/`vi.importActual()`,
/// also collecting path-like string literals (weak `path-literal` edges).
struct DynamicImportVisitor<'a> {
    imports: &'a mut Vec<ParsedImportOutput>,
    literals: &'a mut BTreeSet<String>,
}

/// A string literal that looks like a relative or package path (weak-edge
/// candidate). Import specifiers are filtered out by the caller.
fn is_path_literal(value: &str) -> bool {
    if value.len() < 3 || value.len() > 200 {
        return false;
    }
    if value.contains("://") || value.chars().any(char::is_whitespace) {
        return false;
    }
    value.starts_with("./") || value.starts_with("../") || value.contains('/')
}

impl<'a> Visit<'a> for DynamicImportVisitor<'_> {
    fn visit_string_literal(&mut self, lit: &StringLiteral<'a>) {
        let value = string_literal_value(lit);
        if is_path_literal(&value) {
            self.literals.insert(value);
        }
    }

    fn visit_import_expression(&mut self, expr: &ImportExpression<'a>) {
        if let Expression::StringLiteral(lit) = &expr.source {
            self.imports.push(ParsedImportOutput {
                specifier: string_literal_value(lit),
                names: Names::Star,
                kind: EdgeKind::Dynamic,
                reexports: None,
                type_only: false,
            });
        }
        walk::walk_import_expression(self, expr);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        // oxc always emits `import()` as an ImportExpression, so a
        // CallExpression here is a regular call: look for require() and vi.mock & friends.
        if let Expression::Identifier(ident) = &call.callee {
            if ident.name.as_str() == "require" {
                if let Some(Argument::StringLiteral(lit)) = call.arguments.first() {
                    self.imports.push(ParsedImportOutput {
                        specifier: string_literal_value(lit),
                        names: Names::Star,
                        kind: EdgeKind::Dynamic,
                        reexports: None,
                        type_only: false,
                    });
                }
            }
        } else if let Expression::StaticMemberExpression(member) = &call.callee {
            if let Expression::Identifier(object) = &member.object {
                let property = member.property.name.as_str();
                if MOCK_OBJECTS.contains(&object.name.as_str()) && MOCK_METHODS.contains(&property)
                {
                    if let Some(Argument::StringLiteral(lit)) = call.arguments.first() {
                        self.imports.push(ParsedImportOutput {
                            specifier: string_literal_value(lit),
                            names: Names::Star,
                            kind: EdgeKind::Mock,
                            reexports: None,
                            type_only: false,
                        });
                    }
                }
            }
        }
        walk::walk_call_expression(self, call);
    }
}

/**
 * Parse a TS/TSX (or JS/JSX) module. On parser errors the module is treated
 * as unparsable: callers should fail open (star edges / full export surface),
 * never silently drop edges — this function therefore never throws.
 */
pub fn parse_module(content: &str, filename: &str) -> ParsedModuleOutput {
    let allocator = oxc_allocator::Allocator::default();
    let source_type = SourceType::from_path(filename).unwrap_or_else(|_| SourceType::tsx());
    let parsed = Parser::new(&allocator, content, source_type).parse();
    // A fatal parse error leaves an empty program (recoverable errors still
    // produce a usable partial AST, which is what the TS oxc-parser does too).
    let program = parsed.program;

    let mut imports: Vec<ParsedImportOutput> = Vec::new();
    let mut exports: BTreeSet<String> = BTreeSet::new();

    for stmt in &program.body {
        match stmt {
            Statement::ImportDeclaration(decl) => {
                let specifier = string_literal_value(&decl.source);
                let mut names: Vec<String> = Vec::new();
                let mut namespace = false;
                for spec in decl.specifiers.iter().flatten() {
                    match spec {
                        ImportDeclarationSpecifier::ImportDefaultSpecifier(_) => {
                            names.push("default".to_string());
                        }
                        ImportDeclarationSpecifier::ImportNamespaceSpecifier(_) => {
                            namespace = true;
                        }
                        ImportDeclarationSpecifier::ImportSpecifier(spec) => {
                            names.push(module_export_name(&spec.imported));
                        }
                    }
                }
                // `import type …` at the declaration level, or every named
                // specifier carrying an inline `type` modifier.
                let type_only = decl.import_kind == ImportOrExportKind::Type || {
                    let specifiers: Vec<_> = decl.specifiers.iter().flatten().collect();
                    !specifiers.is_empty()
                        && specifiers.iter().all(|spec| {
                            matches!(spec, ImportDeclarationSpecifier::ImportSpecifier(s) if s.import_kind == ImportOrExportKind::Type)
                        })
                };
                imports.push(ParsedImportOutput {
                    specifier,
                    names: if namespace || names.is_empty() {
                        Names::Star
                    } else {
                        Names::List(names)
                    },
                    kind: EdgeKind::Import,
                    reexports: None,
                    type_only,
                });
            }
            Statement::ExportAllDeclaration(decl) => {
                // Covers both `export * from` and `export * as ns from` — the
                // namespace re-export makes the concrete names unknowable anyway.
                imports.push(ParsedImportOutput {
                    specifier: string_literal_value(&decl.source),
                    names: Names::Star,
                    kind: EdgeKind::ReexportAll,
                    reexports: None,
                    type_only: decl.export_kind == ImportOrExportKind::Type,
                });
            }
            Statement::ExportFromDeclaration(decl) => {
                // `export { a as b } from './mod'`
                let mut names: Vec<String> = Vec::new();
                let mut reexports: HashMap<String, String> = HashMap::new();
                for spec in &decl.specifiers {
                    let imported = module_export_name(&spec.local);
                    names.push(imported.clone());
                    reexports.insert(imported, module_export_name(&spec.exported));
                }
                let type_only = decl.export_kind == ImportOrExportKind::Type
                    || (!decl.specifiers.is_empty()
                        && decl
                            .specifiers
                            .iter()
                            .all(|spec| spec.export_kind == ImportOrExportKind::Type));
                imports.push(ParsedImportOutput {
                    specifier: string_literal_value(&decl.source),
                    names: if names.is_empty() {
                        Names::Star
                    } else {
                        Names::List(names)
                    },
                    kind: EdgeKind::Reexport,
                    reexports: Some(reexports),
                    type_only,
                });
            }
            Statement::ExportDeclaration(decl) => {
                // `export const a = 1` / `export function f() {}` / ...
                collect_declaration_names(&decl.declaration, &mut exports);
            }
            Statement::ExportNamedDeclaration(decl) => {
                // `export { a as b }` (local bindings)
                for spec in &decl.specifiers {
                    exports.insert(module_export_name(&spec.exported));
                }
            }
            Statement::ExportDefaultDeclaration(_) => {
                exports.insert("default".to_string());
            }
            _ => {}
        }
    }

    let mut visitor_literals: BTreeSet<String> = BTreeSet::new();
    let mut visitor = DynamicImportVisitor {
        imports: &mut imports,
        literals: &mut visitor_literals,
    };
    visitor.visit_program(&program);

    // Path literals exclude the module specifiers themselves (those are
    // already static/dynamic/mock edges).
    let specifiers: BTreeSet<&str> = imports.iter().map(|i| i.specifier.as_str()).collect();
    let path_literals: Vec<String> = visitor_literals
        .into_iter()
        .filter(|literal| !specifiers.contains(literal.as_str()))
        .collect();

    ParsedModuleOutput {
        imports,
        exports: exports.into_iter().collect(),
        path_literals,
        // Header annotations are extracted textually, independent of the AST,
        // so even an unparsable file keeps its self-declared watch globs.
        watch_globs: extract_watch_globs(content),
    }
}

/// Exported symbol names for the cache (alias kept for parity with the TS API).
pub fn extract_exported_symbols(content: &str, filename: &str) -> Vec<String> {
    parse_module(content, filename).exports
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names_list(names: &Names) -> Vec<String> {
        match names {
            Names::Star => vec!["*".to_string()],
            Names::List(list) => list.clone(),
        }
    }

    #[test]
    fn extracts_static_imports() {
        let parsed = parse_module(
            "import def, { a, b as c } from './mod';\nimport * as ns from './ns';\nimport './side';",
            "x.ts",
        );
        assert_eq!(parsed.imports.len(), 3);
        assert_eq!(
            names_list(&parsed.imports[0].names),
            vec!["default".to_string(), "a".to_string(), "b".to_string()]
        );
        assert_eq!(parsed.imports[0].kind, EdgeKind::Import);
        assert_eq!(parsed.imports[1].names, Names::Star);
        assert_eq!(parsed.imports[2].names, Names::Star);
    }

    #[test]
    fn extracts_reexports() {
        let parsed = parse_module(
            "export * from './a';\nexport { x as y } from './b';",
            "x.ts",
        );
        assert_eq!(parsed.imports[0].kind, EdgeKind::ReexportAll);
        assert_eq!(parsed.imports[0].names, Names::Star);
        assert_eq!(parsed.imports[1].kind, EdgeKind::Reexport);
        assert_eq!(parsed.imports[1].names, Names::List(vec!["x".to_string()]));
        assert_eq!(
            parsed.imports[1]
                .reexports
                .as_ref()
                .and_then(|r| r.get("x")),
            Some(&"y".to_string())
        );
    }

    #[test]
    fn extracts_dynamic_imports_and_mocks() {
        let parsed = parse_module(
            "const m = await import('./dyn');\nvi.mock('./mocked');\njest.doMock('./other');",
            "x.test.ts",
        );
        let kinds: Vec<EdgeKind> = parsed.imports.iter().map(|i| i.kind).collect();
        assert!(kinds.contains(&EdgeKind::Dynamic));
        assert_eq!(
            parsed
                .imports
                .iter()
                .filter(|i| i.kind == EdgeKind::Mock)
                .map(|i| i.specifier.as_str())
                .collect::<Vec<_>>(),
            vec!["./mocked", "./other"]
        );
    }

    #[test]
    fn extracts_exported_symbols() {
        let parsed = parse_module(
            "export const a = 1;\nexport function f() {}\nexport default class {}\nexport { a as b };\nexport type T = string;\nexport interface I {}",
            "x.ts",
        );
        for name in ["a", "f", "default", "b", "T", "I"] {
            assert!(parsed.exports.contains(&name.to_string()), "missing {name}");
        }
    }

    #[test]
    fn marks_type_only_imports_and_reexports() {
        let parsed = parse_module(
            "import type { T } from './a';\nimport { type U, type V } from './b';\nimport { type W, x } from './c';\nimport { y } from './d';\nexport type * from './e';\nexport type { Z } from './f';\nexport { q } from './g';",
            "x.ts",
        );
        let type_only: Vec<(&str, bool)> = parsed
            .imports
            .iter()
            .map(|i| (i.specifier.as_str(), i.type_only))
            .collect();
        assert_eq!(
            type_only,
            vec![
                ("./a", true),
                ("./b", true),
                ("./c", false), // mixed value/type stays a value edge
                ("./d", false),
                ("./e", true),
                ("./f", true),
                ("./g", false),
            ]
        );
    }

    #[test]
    fn unparsable_modules_fail_open_with_no_edges() {
        let parsed = parse_module("const = ;;; not valid ts {{{", "x.ts");
        assert!(parsed.imports.is_empty());
        assert!(parsed.exports.is_empty());
    }

    #[test]
    fn extracts_prune_watch_header_annotations() {
        let parsed = parse_module(
            "// @prune-watch docs/** AGENTS.md, packages/foo/src/**\n// @prune-watch docs/**\nimport { x } from './mod';",
            "x.test.ts",
        );
        assert_eq!(
            parsed.watch_globs,
            vec![
                "docs/**".to_string(),
                "AGENTS.md".to_string(),
                "packages/foo/src/**".to_string()
            ]
        );
    }

    #[test]
    fn prune_watch_annotations_support_block_headers_and_stop_at_code() {
        let parsed = parse_module(
            "/*\n * @prune-watch docs/**\n */\nconst a = 1;\n// @prune-watch ignored/**",
            "x.test.ts",
        );
        assert_eq!(parsed.watch_globs, vec!["docs/**".to_string()]);
    }
}
