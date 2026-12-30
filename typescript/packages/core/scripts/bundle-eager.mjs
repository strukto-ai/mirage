// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

const toPosix = (p) => p.replaceAll('\\', '/')
const relImport = (from, to) => {
  const rel = toPosix(relative(dirname(from), to))
  return rel.startsWith('.') ? rel : `./${rel}`
}

function walkTs(dir, excludeAbs, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (excludeAbs.has(full)) continue
    if (statSync(full).isDirectory()) walkTs(full, excludeAbs, out)
    else if (full.endsWith('.ts') && !full.endsWith('.test.ts') && !full.endsWith('.d.ts'))
      out.push(full)
  }
  return out.sort()
}

function isTypeOnlyImport(ts, st) {
  const c = st.importClause
  if (!c) return false
  if (c.isTypeOnly) return true
  return Boolean(
    !c.name &&
    c.namedBindings &&
    ts.isNamedImports(c.namedBindings) &&
    c.namedBindings.elements.length > 0 &&
    c.namedBindings.elements.every((e) => e.isTypeOnly),
  )
}

function isTypeOnlyExport(ts, st) {
  return Boolean(
    st.isTypeOnly ||
    (st.exportClause &&
      ts.isNamedExports(st.exportClause) &&
      st.exportClause.elements.length > 0 &&
      st.exportClause.elements.every((e) => e.isTypeOnly)),
  )
}

export function readRuntimeImports(ts, filePath, text) {
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.ES2022, false)
  const specs = []
  for (const st of sf.statements) {
    if (
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      !isTypeOnlyImport(ts, st)
    ) {
      specs.push(st.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(st) &&
      st.moduleSpecifier &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      !isTypeOnlyExport(ts, st)
    ) {
      specs.push(st.moduleSpecifier.text)
    }
  }
  return specs
}

function collectBindings(ts, pattern, out) {
  if (ts.isIdentifier(pattern)) out.push(pattern.text)
  else if (ts.isObjectBindingPattern(pattern) || ts.isArrayBindingPattern(pattern)) {
    for (const el of pattern.elements)
      if (ts.isBindingElement(el)) collectBindings(ts, el.name, out)
  }
}

function extractExports(ts, jsText, filePath) {
  const sf = ts.createSourceFile(filePath, jsText, ts.ScriptTarget.ES2022, false)
  const names = new Set()
  const extStars = []
  for (const st of sf.statements) {
    if (ts.isExportAssignment(st) && !st.isExportEquals) names.add('default')
    else if (ts.isExportDeclaration(st) && !st.isTypeOnly) {
      if (!st.exportClause && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier))
        extStars.push(st.moduleSpecifier.text)
      else if (st.exportClause && ts.isNamespaceExport(st.exportClause))
        names.add(st.exportClause.name.text)
      else if (st.exportClause && ts.isNamedExports(st.exportClause)) {
        for (const el of st.exportClause.elements) if (!el.isTypeOnly) names.add(el.name.text)
      }
    } else if (st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (st.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) names.add('default')
      else if (
        (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) &&
        st.name
      )
        names.add(st.name.text)
      else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          const found = []
          collectBindings(ts, d.name, found)
          for (const n of found) names.add(n)
        }
      }
    }
  }
  return { names: [...names].sort(), extStars }
}

// A chunk exports the value a name has once the chunk has loaded, so an
// exported `let` may be set at the top level or in a static block, never later.
function assertSetAtLoad(ts, filePath, text, label) {
  if (!/^(?:export )?(?:let|var) /m.test(text)) return
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.ES2022, false)
  const variables = []
  const exported = new Set()
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st) && (st.declarationList.flags & ts.NodeFlags.Const) === 0) {
      const found = []
      for (const d of st.declarationList.declarations) collectBindings(ts, d.name, found)
      variables.push(...found)
      if (st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
        for (const n of found) exported.add(n)
    } else if (
      ts.isExportDeclaration(st) &&
      !st.moduleSpecifier &&
      st.exportClause &&
      ts.isNamedExports(st.exportClause)
    ) {
      for (const el of st.exportClause.elements) exported.add((el.propertyName ?? el.name).text)
    }
  }
  const watched = new Set(variables.filter((n) => exported.has(n)))
  const runsLater = (node) =>
    ts.isFunctionLike(node) ||
    (ts.isPropertyDeclaration(node) &&
      !node.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword))
  const visit = (node, later) => {
    let target = null
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    )
      target = node.left
    else if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
      target = node.operand
    if (later && target && ts.isIdentifier(target) && watched.has(target.text)) {
      throw new Error(
        `${label}: ${filePath} sets its exported ${target.text} after it has loaded, which a bundled importer would miss`,
      )
    }
    ts.forEachChild(node, (child) => visit(child, later || runsLater(node)))
  }
  if (watched.size > 0) visit(sf, false)
}

function applyEdits(text, edits) {
  if (edits.length === 0) return text
  let out = '',
    pos = 0
  for (const [start, end, repl] of edits.sort((a, b) => a[0] - b[0])) {
    out += text.slice(pos, start) + repl
    pos = end
  }
  return out + text.slice(pos)
}

function isImportMetaUrl(ts, node) {
  return (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === 'url' &&
    ts.isMetaProperty(node.expression) &&
    node.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.expression.name.text === 'meta'
  )
}

function replaceImportMetaUrl(ts, text, filePath, outfile, finalFile, replacement) {
  if (!text.includes('import.meta.url')) return text
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.ES2022, true)
  const edits = []
  const visit = (node) => {
    // Rebase `new URL('./rel', import.meta.url)` in place so static asset
    // matchers (Next.js/Vercel nft, Vite, webpack) still recognize the literal.
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'URL' &&
      node.arguments?.length === 2 &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text.startsWith('.') &&
      isImportMetaUrl(ts, node.arguments[1])
    ) {
      const raw = node.arguments[0].text
      let rebased = relImport(outfile, resolve(dirname(finalFile), raw))
      if (raw.endsWith('/') && !rebased.endsWith('/')) rebased += '/'
      edits.push([
        node.arguments[0].getStart(sf),
        node.arguments[0].getEnd(),
        JSON.stringify(rebased),
      ])
      return
    }
    if (isImportMetaUrl(ts, node)) edits.push([node.getStart(sf), node.getEnd(), replacement])
    else ts.forEachChild(node, visit)
  }
  visit(sf)
  return applyEdits(text, edits)
}

function rebaseGeneratedRefs(ts, text, filePath, srcFile, outFile, srcDir, tscDistDir) {
  if (!text.includes('generated/')) return text
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.ES2022, true)
  const edits = []
  const check = (lit) => {
    if (!lit || !ts.isStringLiteral(lit) || !lit.text.startsWith('.')) return
    const abs = resolve(dirname(srcFile), lit.text)
    if (!abs.startsWith(srcDir + '/') && !abs.startsWith(srcDir + '\\')) return
    const rel = relative(srcDir, abs)
    if (!toPosix(rel).startsWith('generated/')) return
    const js = resolve(tscDistDir, rel.replace(/\.ts$/, '.js'))
    edits.push([
      lit.getStart(sf),
      lit.getEnd(),
      JSON.stringify(relImport(outFile, existsSync(js) ? js : resolve(tscDistDir, rel))),
    ])
  }
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
      check(node.moduleSpecifier)
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      check(node.arguments[0])
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return applyEdits(text, edits)
}

function assertNoRelativeTemplateImport(ts, text, filePath, label) {
  if (!text.includes('import(')) return
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.ES2022, true)
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1
    ) {
      const arg = node.arguments[0]
      const head = ts.isNoSubstitutionTemplateLiteral(arg)
        ? arg.text
        : ts.isTemplateExpression(arg)
          ? arg.head.text
          : ''
      if (head.startsWith('.'))
        throw new Error(
          `${label}: unsupported relative template import() in ${filePath}: ${arg.getText(sf)}`,
        )
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
}

function assertPureAscii(bytes, filePath, label) {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] > 0x7f)
      throw new Error(
        `${label}: non-ASCII byte 0x${bytes[i].toString(16)} at offset ${i} in ${filePath}`,
      )
  }
}

// Flags non-declaration top-level statements, bare side-effect imports, and
// class static blocks. Modules whose side effect lives inside a variable
// initializer (e.g. top-level readFileSync or process.getuid) use deferredEntries.
export function hasTopLevelSideEffect(ts, filePath, text) {
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.ES2022, false)
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      if (!st.importClause) return true
      continue
    }
    if (ts.isClassDeclaration(st)) {
      if (st.members.some((m) => ts.isClassStaticBlockDeclaration(m))) return true
      continue
    }
    if (
      !ts.isExportDeclaration(st) &&
      !ts.isInterfaceDeclaration(st) &&
      !ts.isTypeAliasDeclaration(st) &&
      !ts.isFunctionDeclaration(st) &&
      !ts.isVariableStatement(st) &&
      !ts.isEnumDeclaration(st) &&
      !ts.isExportAssignment(st) &&
      !ts.isModuleDeclaration(st)
    ) {
      return true
    }
  }
  return false
}

export async function bundleEager({
  esbuild,
  ts,
  pkgRoot: rawPkgRoot,
  outDir: rawOutDir,
  eagerEntries,
  extraEagerEntries = [],
  deferredEntries = [],
  narrowEntries = [],
  workerEntries = [],
  excludeDirs = [],
  strata = [],
  isExternalSideEffect = () => false,
  target = 'node22.20',
  label = rawPkgRoot,
}) {
  const pkgRoot = realpathSync(rawPkgRoot)
  const srcDir = join(pkgRoot, 'src')
  const tscDistDir = join(pkgRoot, 'dist')
  const outDir = resolve(pkgRoot, relative(rawPkgRoot, rawOutDir))
  const sameDir = outDir === tscDistDir
  const excludeAbs = new Set(excludeDirs.map((d) => resolve(srcDir, d)))
  const files = walkTs(srcDir, excludeAbs)
  const fileSet = new Set(files)
  const relOf = (f) => toPosix(relative(srcDir, f))
  const finalOf = (f) => join(outDir, relOf(f).replace(/\.ts$/, '.js'))
  const tscOf = (f) => join(tscDistDir, relOf(f).replace(/\.ts$/, '.js'))

  const resolveLocal = (fromFile, spec) => {
    if (!spec.startsWith('.')) return null
    const cand = resolve(dirname(fromFile), spec)
    for (const c of [
      cand,
      cand.endsWith('.js') ? cand.slice(0, -3) + '.ts' : '',
      cand + '.ts',
      join(cand, 'index.ts'),
    ]) {
      if (c && fileSet.has(c)) return c
    }
    return null
  }
  const resolveExtTarget = (fromFile, spec) => {
    const abs = resolve(dirname(fromFile), spec)
    if (abs.startsWith(srcDir + '/') || abs.startsWith(srcDir + '\\')) {
      const rel = relative(srcDir, abs)
      const js = resolve(tscDistDir, rel.replace(/\.ts$/, '.js'))
      return existsSync(js) ? js : resolve(tscDistDir, rel)
    }
    return spec.endsWith('.ts') && existsSync(abs.slice(0, -3) + '.js')
      ? abs.slice(0, -3) + '.js'
      : abs
  }

  // Unbundled mode fills outDir with plain tsc output so tsx + c8 --all work untouched.
  if (process.env.MIRAGE_UNBUNDLED_NODE === '1') {
    if (sameDir && existsSync(join(outDir, '_chunks'))) {
      throw new Error(
        `${label}: MIRAGE_UNBUNDLED_NODE=1 refuses existing _chunks/ in ${outDir}; rebuild with tsc first`,
      )
    }
    if (!sameDir) {
      rmSync(outDir, { recursive: true, force: true })
      mkdirSync(outDir, { recursive: true })
      for (const f of files) {
        const dst = finalOf(f)
        mkdirSync(dirname(dst), { recursive: true })
        writeFileSync(
          dst,
          rebaseGeneratedRefs(
            ts,
            readFileSync(tscOf(f), 'utf8'),
            tscOf(f),
            f,
            dst,
            srcDir,
            tscDistDir,
          ),
        )
        if (existsSync(tscOf(f) + '.map')) cpSync(tscOf(f) + '.map', dst + '.map')
      }
    }
    console.log(
      `bundle-eager (${label}): MIRAGE_UNBUNDLED_NODE=1, left ${files.length} plain tsc files`,
    )
    return { mode: 'unbundled', modules: files.length }
  }

  const statEdges = new Map()
  const tscStatEdges = new Map()
  const runtimeSpecsByFile = new Map()
  const exportInfo = new Map()
  const sideEffects = new Set()
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    assertNoRelativeTemplateImport(ts, text, f, label)
    const runtimeSpecs = readRuntimeImports(ts, f, text)
    runtimeSpecsByFile.set(f, runtimeSpecs)
    if (
      hasTopLevelSideEffect(ts, f, text) ||
      runtimeSpecs.some((s) => !s.startsWith('.') && isExternalSideEffect(s))
    ) {
      sideEffects.add(f)
    }
    const tsTargets = new Set(runtimeSpecs.map((s) => resolveLocal(f, s)).filter(Boolean))
    statEdges.set(f, tsTargets)
    const tscFile = tscOf(f)
    if (!existsSync(tscFile)) throw new Error(`${label}: missing tsc output ${tscFile}`)
    const tscText = readFileSync(tscFile, 'utf8')
    const tscTargets = new Set(tsTargets)
    for (const spec of readRuntimeImports(ts, tscFile, tscText)) {
      const target = resolveLocal(f, spec)
      if (target) tscTargets.add(target)
    }
    tscStatEdges.set(f, tscTargets)
    exportInfo.set(f, extractExports(ts, tscText, tscFile))
  }

  const closure = (entries, skip = new Set(), edgeMap = statEdges) => {
    const out = new Set()
    const stack = entries
      .map((r) => {
        const f = resolve(srcDir, r)
        if (!fileSet.has(f)) throw new Error(`${label}: entry not found: ${r}`)
        return f
      })
      .reverse()
    while (stack.length) {
      const u = stack.pop()
      if (out.has(u) || skip.has(u)) continue
      out.add(u)
      for (const v of edgeMap.get(u)) stack.push(v)
    }
    return out
  }

  const workerSet = new Set(
    workerEntries.map((r) => {
      const f = resolve(srcDir, r)
      if (!fileSet.has(f)) throw new Error(`${label}: worker entry not found: ${r}`)
      return f
    }),
  )
  for (const [u, vs] of statEdges) {
    for (const v of vs) {
      if (workerSet.has(v))
        throw new Error(`${label}: worker entry ${relOf(v)} is statically imported by ${relOf(u)}`)
    }
  }

  // Narrow entries stay as plain tsc JS files (verbatimModuleSyntax: true),
  // so their closure must also follow bare imports emitted by tsc.
  const narrowSet = closure(narrowEntries, new Set(), tscStatEdges)
  const baseSet = closure(eagerEntries, narrowSet)
  const extraSkip = new Set([...narrowSet, ...baseSet])
  const extraFull = closure(extraEagerEntries, extraSkip)
  const allEager = new Set([...baseSet, ...extraFull])
  const explicitDeferred = new Set(
    deferredEntries.map((r) => {
      const f = resolve(srcDir, r)
      if (!fileSet.has(f)) throw new Error(`${label}: deferred entry not found: ${r}`)
      return f
    }),
  )
  // Keep opt-in registration (from extraFull) and explicitly deferred side-effect
  // modules (across baseSet and extraFull) outside the shared eager chunk so
  // importing sibling subpaths never triggers them, while keeping pure deps bundled.
  const deferredSet = new Set([
    ...[...extraFull].filter((f) => sideEffects.has(f)),
    ...[...allEager].filter((f) => explicitDeferred.has(f)),
  ])
  let propagated = true
  while (propagated) {
    propagated = false
    for (const f of allEager) {
      if (deferredSet.has(f)) continue
      for (const dep of statEdges.get(f)) {
        if (deferredSet.has(dep)) {
          deferredSet.add(f)
          propagated = true
          break
        }
      }
    }
  }
  const eagerSet = new Set([...allEager].filter((f) => !deferredSet.has(f)))
  const eagerEntryFiles = [...new Set([...eagerEntries, ...extraEagerEntries])]
    .map((r) => resolve(srcDir, r))
    .filter((f) => eagerSet.has(f))
  for (const w of workerSet) {
    if (eagerSet.has(w) || narrowSet.has(w) || deferredSet.has(w))
      throw new Error(`${label}: worker entry ${relOf(w)} is inside eager/narrow closure`)
  }
  const lazySet = new Set(
    files.filter(
      (f) => !narrowSet.has(f) && !eagerSet.has(f) && !deferredSet.has(f) && !workerSet.has(f),
    ),
  )

  // Partition eagerSet by monotone effect strata (e.g. voice, rs-wasm, shell-wasm, zod)
  // so pure/lower-effect subpaths never execute higher-effect initializers or load Wasm.
  // Because taint is monotone along static edges, cross-stratum imports form a strict DAG.
  const stratumMask = new Map()
  for (const f of files) {
    let mask = 0
    const specs = runtimeSpecsByFile.get(f) ?? []
    for (let i = 0; i < strata.length; i += 1) {
      if (strata[i].match(f, specs, relOf(f))) mask |= 1 << i
    }
    stratumMask.set(f, mask)
  }
  if (strata.length > 0) {
    let maskChanged = true
    while (maskChanged) {
      maskChanged = false
      for (const f of files) {
        let mask = stratumMask.get(f)
        for (const dep of statEdges.get(f)) mask |= stratumMask.get(dep)
        if (mask !== stratumMask.get(f)) {
          stratumMask.set(f, mask)
          maskChanged = true
        }
      }
    }
  }
  const bucketNameOfMask = (mask) => {
    if (strata.length === 0) return ''
    if (mask === 0) return 'pure'
    let name = ''
    for (let i = 0; i < strata.length; i += 1) {
      if ((mask & (1 << i)) !== 0) name += strata[i].tag
    }
    return name
  }
  const chunkFileForMask = (mask) => {
    const name = bucketNameOfMask(mask)
    return join(outDir, name ? `_chunks/eager-${name}.js` : '_chunks/eager.js')
  }

  const commonEsbuild = {
    absWorkingDir: pkgRoot,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target,
    minify: true,
    legalComments: 'none',
    keepNames: true,
    lineLimit: 500,
    charset: 'ascii',
    sourcemap: true,
    splitting: false,
    write: false,
    metafile: true,
    logLevel: 'warning',
    tsconfigRaw: {
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        verbatimModuleSyntax: false,
        useDefineForClassFields: true,
      },
    },
  }
  const emittedJs = new Map()
  const emittedMaps = new Map()
  const asciiTargets = []
  const normalizeOutputs = (result, fallbackSource = null) => {
    for (const file of result.outputFiles) {
      if (file.path.endsWith('.js.map')) {
        const map = JSON.parse(file.text)
        const mapDir = dirname(file.path)
        const hasContent = Array.isArray(map.sourcesContent)
        map.sources = map.sources.map((s, i) => {
          if (s.startsWith('mirage-chunk-ref:')) {
            if (hasContent) map.sourcesContent[i] = null
            const raw = s.slice('mirage-chunk-ref:'.length)
            return toPosix(relative(mapDir, resolve(pkgRoot, raw)))
          }
          if (s.startsWith('mirage-chunk-ns:')) {
            if (hasContent) map.sourcesContent[i] = null
            return s.slice('mirage-chunk-ns:'.length)
          }
          if (s.startsWith('mirage-entry:')) {
            if (hasContent) map.sourcesContent[i] = null
            return fallbackSource ? toPosix(relative(mapDir, fallbackSource)) : ''
          }
          return isAbsolute(s) ? toPosix(relative(mapDir, s)) : s
        })
        if (hasContent && map.sourcesContent.length !== map.sources.length) {
          throw new Error(
            `${label}: sourcemap sources/sourcesContent length mismatch in ${file.path} (${map.sources.length} vs ${map.sourcesContent.length})`,
          )
        }
        emittedMaps.set(file.path, JSON.stringify(map))
      } else {
        assertPureAscii(file.contents, file.path, label)
        emittedJs.set(file.path, file.text)
        asciiTargets.push(file.path)
      }
    }
  }
  const entryFirst = new Set(eagerEntryFiles)
  const eagerList = [...eagerEntryFiles, ...[...eagerSet].filter((f) => !entryFirst.has(f)).sort()]
  const modId = new Map(eagerList.map((f, i) => [f, i]))
  const aliasOf = (f, n) => `__m${modId.get(f)}_${n}`
  const starLines = (f) => {
    const { extStars } = exportInfo.get(f)
    for (const s of extStars) {
      if (s.startsWith('.')) {
        throw new Error(
          `${label}: unsupported relative export * (${JSON.stringify(s)}) in eager module ${relOf(f)}`,
        )
      }
    }
    return extStars.map((s) => `export * from ${JSON.stringify(s)}`)
  }
  const makeStubText = (f, targetSpec) => {
    const { names } = exportInfo.get(f)
    const lines = starLines(f)
    if (names.length > 0)
      lines.push(
        `export { ${names.map((n) => `${aliasOf(f, n)} as ${n}`).join(', ')} } from ${JSON.stringify(targetSpec)}`,
      )
    else lines.push(`import ${JSON.stringify(targetSpec)}`)
    return lines.join('\n') + '\n'
  }
  // V8 compiles a function when it is first called and looks up each name the
  // function takes from its module: a plain variable by hash, an import or an
  // export by trying them one by one. A chunk has thousands of those, and a
  // first call inside one took twice as long for it. So names cross a chunk's
  // edge through plain variables: it exports aliases, and takes what it needs
  // off the other chunk's namespace.
  const makeEntryText = (f) => {
    const { names } = exportInfo.get(f)
    if (names.length === 0) return `import ${JSON.stringify(f)}`
    assertSetAtLoad(ts, f, readFileSync(f, 'utf8'), label)
    const taken = names.map((n) => `${n} as ${aliasOf(f, n)}$`).join(', ')
    const given = names.map((n) => `${aliasOf(f, n)} = ${aliasOf(f, n)}$`).join(', ')
    return `import { ${taken} } from ${JSON.stringify(f)}\nexport const ${given}`
  }
  const makeRefText = (f, chunkSpec) => {
    const { names } = exportInfo.get(f)
    if (names.length === 0) return makeStubText(f, chunkSpec)
    const lines = starLines(f)
    lines.push(
      `import { chunk } from ${JSON.stringify(`mirage-chunk-ns:${chunkSpec}`)}`,
      `const { ${names.map((n) => `${aliasOf(f, n)}: ${n}$`).join(', ')} } = chunk`,
      `export { ${names.map((n) => `${n}$ as ${n}`).join(', ')} }`,
    )
    return lines.join('\n') + '\n'
  }

  const makePlugin = (name, outfile, mode, entryContents, bucketMask = 0) => ({
    name,
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.path.startsWith('mirage-chunk-ns:'))
          return { path: args.path.slice('mirage-chunk-ns:'.length), namespace: 'mirage-chunk-ns' }
        if (args.namespace === 'mirage-chunk-ref' || args.namespace === 'mirage-chunk-ns')
          return { path: args.path, external: true }
        if (args.kind === 'entry-point')
          return mode === 'eager'
            ? { path: 'entry:eager', namespace: 'mirage-entry' }
            : { path: args.path, namespace: 'file' }
        if (args.namespace === 'mirage-entry') return { path: args.path, namespace: 'file' }
        if (!args.path.startsWith('.')) return { path: args.path, external: true }
        const local = resolveLocal(args.importer, args.path)
        if (args.kind === 'dynamic-import') {
          return {
            path: relImport(
              outfile,
              local ? finalOf(local) : resolveExtTarget(args.importer, args.path),
            ),
            external: true,
          }
        }
        if (local && mode === 'worker') return { path: local, namespace: 'file' }
        if (local && eagerSet.has(local)) {
          const depMask = stratumMask.get(local)
          if (depMask === bucketMask) return { path: local, namespace: 'file' }
          if ((depMask & ~bucketMask) !== 0)
            throw new Error(
              `${label}: stratum inversion ${relOf(args.importer)} (${bucketNameOfMask(bucketMask)}) -> ${relOf(local)} (${bucketNameOfMask(depMask)})`,
            )
          return { path: local, namespace: 'mirage-chunk-ref' }
        }
        // Type-only re-exports still hit onResolve before esbuild elides them; runtime leaks fail metafile/emitted checks.
        return {
          path: relImport(
            outfile,
            local ? finalOf(local) : resolveExtTarget(args.importer, args.path),
          ),
          external: true,
        }
      })
      if (mode === 'eager') {
        build.onLoad({ filter: /.*/, namespace: 'mirage-entry' }, () => ({
          contents: entryContents,
          loader: 'ts',
          resolveDir: pkgRoot,
        }))
        build.onLoad({ filter: /.*/, namespace: 'mirage-chunk-ref' }, (args) => ({
          contents: makeRefText(
            args.path,
            relImport(outfile, chunkFileForMask(stratumMask.get(args.path))),
          ),
          loader: 'js',
          resolveDir: dirname(outfile),
        }))
        build.onLoad({ filter: /.*/, namespace: 'mirage-chunk-ns' }, (args) => ({
          contents: `import * as chunk from ${JSON.stringify(args.path)}\nexport { chunk }\n`,
          loader: 'js',
          resolveDir: dirname(outfile),
        }))
      }
      build.onLoad({ filter: /.*/, namespace: 'file' }, (args) => {
        if (!fileSet.has(args.path)) return null
        const finalFile = finalOf(args.path)
        const repl = `(typeof import.meta.url === 'string' ? new URL(${JSON.stringify(relImport(outfile, finalFile))}, import.meta.url).href : undefined)`
        return {
          contents: replaceImportMetaUrl(
            ts,
            readFileSync(args.path, 'utf8'),
            args.path,
            outfile,
            finalFile,
            repl,
          ),
          loader: 'ts',
          resolveDir: dirname(args.path),
        }
      })
    },
  })

  const buckets = new Map()
  for (const f of eagerList) {
    const mask = stratumMask.get(f)
    if (!buckets.has(mask)) buckets.set(mask, [])
    buckets.get(mask).push(f)
  }
  const chunkMaskByFile = new Map()
  const deferredOutFiles = new Set([...deferredSet].map((f) => finalOf(f)))
  let totalChunkBytes = 0
  for (const [mask, bucketFiles] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
    const chunkFile = chunkFileForMask(mask)
    chunkMaskByFile.set(chunkFile, mask)
    const chunkRes = await esbuild.build({
      ...commonEsbuild,
      entryPoints: ['entry:eager'],
      outfile: chunkFile,
      plugins: [
        makePlugin(
          `mirage-eager-${bucketNameOfMask(mask) || 'all'}`,
          chunkFile,
          'eager',
          `${bucketFiles.map(makeEntryText).join('\n')}\n`,
          mask,
        ),
      ],
    })
    normalizeOutputs(chunkRes, bucketFiles[0])
    totalChunkBytes += Buffer.byteLength(emittedJs.get(chunkFile))
    for (const input of Object.keys(chunkRes.metafile.inputs)) {
      if (input.startsWith('mirage-')) continue
      const abs = resolve(pkgRoot, input)
      if (fileSet.has(abs) && (!eagerSet.has(abs) || stratumMask.get(abs) !== mask))
        throw new Error(
          `${label}: wrong-stratum or non-eager file leaked into ${bucketNameOfMask(mask) || 'eager'} chunk: ${relOf(abs)}`,
        )
    }
    for (const spec of readRuntimeImports(ts, chunkFile, emittedJs.get(chunkFile))) {
      if (!spec.startsWith('.')) {
        if (isExternalSideEffect(spec))
          throw new Error(`${label}: eager chunk statically imports side-effect external ${spec}`)
        continue
      }
      const target = resolve(dirname(chunkFile), spec)
      if (deferredOutFiles.has(target))
        throw new Error(`${label}: eager chunk statically imports deferred module ${spec}`)
      if (chunkMaskByFile.has(target)) {
        const depMask = chunkMaskByFile.get(target)
        if (depMask === mask || (depMask & ~mask) !== 0)
          throw new Error(`${label}: invalid inter-chunk edge ${chunkFile} -> ${spec}`)
      }
    }
    for (const f of bucketFiles) {
      const stub = finalOf(f)
      emittedJs.set(stub, makeStubText(f, relImport(stub, chunkFile)))
    }
  }
  for (const f of [...workerSet].sort()) {
    const outFile = finalOf(f)
    normalizeOutputs(
      await esbuild.build({
        ...commonEsbuild,
        entryPoints: [f],
        outfile: outFile,
        plugins: [makePlugin(`mirage-worker-${relOf(f)}`, outFile, 'worker')],
      }),
    )
  }

  const plainMaps = new Map()
  const plainFiles = [...narrowSet, ...deferredSet, ...lazySet].sort()
  for (const f of plainFiles) {
    const dst = finalOf(f)
    const raw = readFileSync(tscOf(f), 'utf8')
    const code = sameDir ? raw : rebaseGeneratedRefs(ts, raw, tscOf(f), f, dst, srcDir, tscDistDir)
    if (!sameDir || !existsSync(dst)) emittedJs.set(dst, code)
    if (!sameDir && existsSync(tscOf(f) + '.map')) plainMaps.set(dst + '.map', tscOf(f) + '.map')
  }

  const pkgRootPosix = toPosix(pkgRoot)
  const checkFiles = new Map(emittedJs)
  if (sameDir) {
    for (const f of plainFiles)
      if (!checkFiles.has(finalOf(f))) checkFiles.set(finalOf(f), readFileSync(finalOf(f), 'utf8'))
  }
  for (const [fp, code] of checkFiles) {
    if (
      code.includes('mirage-entry:') ||
      code.includes('mirage-chunk-ref:') ||
      code.includes('mirage-chunk-ns:') ||
      code.includes(pkgRoot) ||
      code.includes(pkgRootPosix)
    )
      throw new Error(`${label}: leaked local build path in ${fp}`)
    const sf = ts.createSourceFile(fp, code, ts.ScriptTarget.ES2022, true)
    const verify = (spec, attr) => {
      if (!spec.startsWith('.')) return
      const target = resolve(dirname(fp), spec)
      if (!checkFiles.has(target) && !existsSync(target))
        throw new Error(`${label}: missing target ${fp} -> ${spec}`)
      if (spec.endsWith('.json') && !/type\s*:\s*['"]json['"]/.test(attr))
        throw new Error(`${label}: missing JSON import attribute in ${fp} -> ${spec}`)
    }
    const walk = (n) => {
      if (
        (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
        n.moduleSpecifier &&
        ts.isStringLiteral(n.moduleSpecifier)
      ) {
        verify(n.moduleSpecifier.text, n.attributes ? n.attributes.getText(sf) : '')
      } else if (
        ts.isCallExpression(n) &&
        n.expression.kind === ts.SyntaxKind.ImportKeyword &&
        n.arguments[0] &&
        ts.isStringLiteral(n.arguments[0])
      ) {
        verify(n.arguments[0].text, n.arguments[1] ? n.arguments[1].getText(sf) : '')
      }
      ts.forEachChild(n, walk)
    }
    walk(sf)
  }

  if (!sameDir) rmSync(outDir, { recursive: true, force: true })
  else {
    rmSync(join(outDir, '_chunks'), { recursive: true, force: true })
    for (const f of eagerList) rmSync(finalOf(f) + '.map', { force: true })
  }
  for (const [fp, content] of emittedJs) {
    mkdirSync(dirname(fp), { recursive: true })
    writeFileSync(fp, content)
  }
  for (const [fp, content] of emittedMaps) {
    mkdirSync(dirname(fp), { recursive: true })
    writeFileSync(fp, content)
  }
  for (const [dst, src] of plainMaps) {
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(src, dst)
  }
  console.log(
    `bundle-eager (${label}): eager=${eagerList.length} (${buckets.size} chunks, ${Math.round(totalChunkBytes / 1024)} KB), deferred=${deferredSet.size}, narrow=${narrowSet.size}, lazy=${lazySet.size}, workers=${workerSet.size}, ascii=${asciiTargets.length}`,
  )
  return {
    mode: 'eager',
    eager: eagerList.length,
    chunks: buckets.size,
    deferred: deferredSet.size,
    narrow: narrowSet.size,
    lazy: lazySet.size,
    workers: workerSet.size,
  }
}
