import type Parser from 'tree-sitter';
import { SupportedLanguages, type NameClaim, type TypeRef } from 'gitnexus-shared';
import type { RenameOccurrence, RenameProvider, RenameSource } from '../../rename-provider.js';
import {
  createTreeSitterRenameSource,
  innermostRenameScope,
  nodeRange,
} from '../rename-tree-sitter.js';
import { graphRenameFamily } from '../rename-family.js';
import { simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import {
  buildGraphNodeLookup,
  qualifiedKey,
} from '../../scope-resolution/graph-bridge/node-lookup.js';
import { isExportedGoName } from './name-fallback-visibility.js';
import { goPackageDir, inferGoPackageName } from './package-clause.js';

const keywords = new Set(
  'break default func interface select case defer go map struct chan else goto package switch const fallthrough if range type continue for import return var'.split(
    ' ',
  ),
);
const names = new Set([
  'identifier',
  'type_identifier',
  'field_identifier',
  'package_identifier',
  'label_name',
]);
function role(node: Parser.SyntaxNode): RenameOccurrence['role'] {
  const parent = node.parent;
  if (node.type === 'label_name' || parent?.type === 'package_clause') return 'unrelated';
  if (parent?.type === 'import_spec') return 'alias';
  if (
    parent &&
    [
      'parameter_declaration',
      'variadic_parameter_declaration',
      'type_parameter_declaration',
    ].includes(parent.type) &&
    node.type === 'identifier'
  )
    return 'binding';
  return 'name';
}

const parseSource = createTreeSitterRenameSource({
  isName: (node) => names.has(node.type),
  skip: (node) => node.type === 'comment',
  role,
  reference,
});

const declaredTypes = new WeakMap<Parser.Tree, ReadonlyMap<string, Parser.SyntaxNode>>();

/** What a type that is declared in the same file stands for. A struct keeps its own name. */
function declaredType(type: Parser.SyntaxNode | null, tree: Parser.Tree): Parser.SyntaxNode | null {
  let types = declaredTypes.get(tree);
  if (!types) {
    const specs = tree.rootNode.namedChildren
      .filter((child) => child.type === 'type_declaration')
      .flatMap((child) => child.namedChildren);
    types = new Map(
      specs.flatMap((spec) => {
        const name = spec.childForFieldName('name');
        const value = spec.childForFieldName('type');
        return name && value && value.type !== 'struct_type' ? [[name.text, value]] : [];
      }),
    );
    declaredTypes.set(tree, types);
  }
  const seen = new Set<string>();
  while (type?.type === 'type_identifier' && !seen.has(type.text)) {
    seen.add(type.text);
    type = types.get(type.text) ?? type;
  }
  return type;
}

/**
 * The named type whose field a composite literal key can write: `Order` in `Order{Price: 1}`
 * and in `[]*Order{{Price: 1}}`. Empty when the type cannot be read from the file, undefined
 * when the name is not a key or is an ordinary expression, as in a map.
 */
function literalKeyType(node: Parser.SyntaxNode, tree: Parser.Tree): string | undefined {
  const isKey = (element: Parser.SyntaxNode | null) =>
    element?.parent?.type === 'keyed_element' &&
    element.parent.childForFieldName('key')?.id === element.id;
  let element = node.parent;
  if (element?.type !== 'literal_element' || !isKey(element)) return undefined;
  // An inner literal without a type takes the element type of the literal around it.
  const sides: ('key' | 'value')[] = [];
  let body = element.parent?.parent ?? null;
  while (body && body.parent?.type !== 'composite_literal') {
    element = body.parent;
    sides.unshift(isKey(element) ? 'key' : 'value');
    body = (element?.parent?.type === 'keyed_element' ? element.parent : element)?.parent ?? null;
  }
  let type = declaredType(body?.parent?.childForFieldName('type') ?? null, tree);
  for (const side of sides) {
    type = type?.childForFieldName(type.type === 'map_type' ? side : 'element') ?? null;
    if (type?.type === 'pointer_type') type = type.namedChild(0);
    type = declaredType(type, tree);
  }
  if (type?.type === 'generic_type') type = type.childForFieldName('type');
  if (type?.type === 'type_identifier' || type?.type === 'qualified_type') return type.text;
  return type && /^(?:map|slice|array|implicit_length_array|struct)_type$/.test(type.type)
    ? undefined
    : '';
}

/** A receiver spelling that no Go name can have. It is typed in `withLexicalClaims`. */
const literalReceiver = (type: string): string => `${type}{}`;

function withLexicalClaims(source: RenameSource): RenameSource {
  const parameters = new Map<string, NameClaim[]>();
  const literals = new Map<string, Map<string, TypeRef>>();
  for (const { node, referenceSite } of source.occurrences) {
    const rawName =
      node && source.tree && referenceSite?.explicitReceiver && literalKeyType(node, source.tree);
    if (!rawName) continue;
    const scope = referenceSite.inScope;
    const types = literals.get(scope) ?? new Map<string, TypeRef>();
    types.set(literalReceiver(rawName), { rawName, declaredAtScope: scope, source: 'annotation' });
    literals.set(scope, types);
  }
  for (const occurrence of source.occurrences) {
    if (occurrence.role !== 'binding' || !occurrence.node) continue;
    const scope = innermostRenameScope(source.parsed, occurrence.node);
    if (scope)
      parameters.set(scope, [
        ...(parameters.get(scope) ?? []),
        {
          name: occurrence.name,
          range: occurrence.range,
          kind: 'binding',
          purpose: occurrence.node.parent?.type === 'type_parameter_declaration' ? 'both' : 'value',
          hoisted: true,
        },
      ]);
  }
  return {
    ...source,
    parsed: {
      ...source.parsed,
      scopes: source.parsed.scopes.map((scope) => {
        const claims: NameClaim[] = [
          ...(scope.nameClaims ?? []),
          ...(parameters.get(scope.id) ?? []),
        ];
        for (const [name, bindings] of scope.bindings)
          for (const binding of bindings) {
            const { def } = binding;
            if (
              binding.origin !== 'local' ||
              !['Variable', 'Const'].includes(def.type) ||
              !def.declarationRange
            )
              continue;
            claims.push({
              name,
              range: def.declarationRange,
              kind: 'binding',
              purpose: 'value',
              ...(scope.kind === 'Module'
                ? { hoisted: true }
                : {
                    inactive: 'outer',
                    availableFrom: {
                      startLine: def.declarationRange.endLine,
                      startCol: def.declarationRange.endCol,
                    },
                  }),
            });
          }
        const typeBindings = new Map([...scope.typeBindings, ...(literals.get(scope.id) ?? [])]);
        return { ...scope, nameClaims: claims, typeBindings };
      }),
    },
  };
}
function reference(node: Parser.SyntaxNode, source: RenameSource) {
  const parent = node.parent;
  if (
    !parent ||
    node.type === 'field_identifier' ||
    node.type === 'label_name' ||
    parent.type === 'import_spec' ||
    parent.type === 'package_clause'
  )
    return undefined;
  if (
    parent.childForFieldName('name')?.id === node.id &&
    ['function_declaration', 'method_declaration', 'var_spec', 'const_spec', 'type_spec'].includes(
      parent.type,
    )
  )
    return undefined;
  const inScope = innermostRenameScope(source.parsed, node);
  if (!inScope) return undefined;
  const range = nodeRange(node);
  // A key of a struct literal names a field and never the function or variable of that name.
  const literalType = source.tree && literalKeyType(node, source.tree);
  if (literalType !== undefined)
    return {
      name: node.text,
      nameRange: range,
      atRange: range,
      inScope,
      kind: 'write' as const,
      explicitReceiver: { name: literalReceiver(literalType) },
    };
  return {
    name: node.text,
    nameRange: range,
    atRange: range,
    inScope,
    kind: 'read' as const,
    ...(node.type === 'type_identifier' ? { lookupPurpose: 'type' as const } : {}),
  };
}

type GoSourceFile = Pick<RenameSource, 'path' | 'content'>;

const packageKeys = new WeakMap<GoSourceFile, string | undefined>();

/**
 * A Go package is a directory plus its package clause: `api` and its external
 * test package `api_test` share a directory but cannot see each other's
 * unexported names. Undefined when the clause cannot be read, which proves no
 * package identity at all.
 */
function goPackageKey(file: GoSourceFile): string | undefined {
  if (packageKeys.has(file)) return packageKeys.get(file);
  const name = inferGoPackageName(file.content);
  const key = name === null ? undefined : `${goPackageDir(file.path)}\0${name}`;
  packageKeys.set(file, key);
  return key;
}

/**
 * Whether renaming `oldName` to `newName` stops `user` from naming a symbol
 * declared in `declaring`. Only an exported name crosses a package boundary, so
 * an exported-to-unexported rename is safe exactly when every use stays in the
 * declaring package. The re-resolution pass cannot catch this: it resolves the
 * unexported name back to the same declaration, so identity is unchanged while
 * the program no longer compiles.
 */
export function hidesExportFromPackage(input: {
  readonly oldName: string;
  readonly newName: string;
  readonly declaring: GoSourceFile | undefined;
  readonly user: GoSourceFile;
}): boolean {
  if (!isExportedGoName(input.oldName) || isExportedGoName(input.newName)) return false;
  if (input.declaring?.path === input.user.path) return false;
  const home = input.declaring && goPackageKey(input.declaring);
  return home === undefined || goPackageKey(input.user) !== home;
}

/**
 * cgo writes a C tag as `C.struct_tag`, `C.enum_tag` or `C.union_tag` and a C size as
 * `C.sizeof_T`, so a written name is never the spelling of the C declaration it denotes.
 */
function cgoCNames(name: string): readonly string[] {
  const sized = name.replace(/^sizeof_(?=.)/, '');
  const tagged = sized.replace(/^(?:struct|enum|union)_(?=.)/, '');
  return [...new Set([sized, tagged])].filter((spelling) => spelling !== name);
}

export const goRenameProvider: RenameProvider = {
  // An indexed C source may call a function exported with a cgo `//export` directive.
  interoperatesWithSourceProvider: (provider) => provider.id === SupportedLanguages.C,
  boundaryNames: (name, peer) =>
    [SupportedLanguages.C, SupportedLanguages.CPlusPlus].includes(peer.id) ? cgoCNames(name) : [],
  matchesGraphIdentity({ definition, node, graph, files }) {
    const ownName = definition.qualifiedName;
    if (!ownName) return false;
    const packageName = files
      .get(definition.filePath)
      ?.tree?.rootNode.namedChildren.find((child) => child.type === 'package_clause')
      ?.namedChildren.find((child) => child.type === 'package_identifier')?.text;
    if (node.properties.qualifiedName)
      return (
        node.properties.qualifiedName === (packageName ? `${packageName}.${ownName}` : ownName)
      );
    return (
      buildGraphNodeLookup(graph).get(qualifiedKey(definition.filePath, node.label, ownName)) ===
      node.id
    );
  },
  symbolFamily(context) {
    return graphRenameFamily(context, {
      matches: (left, right) =>
        !!left.ownerId &&
        !!right.ownerId &&
        simpleQualifiedName(left) === simpleQualifiedName(right) &&
        left.parameterCount === right.parameterCount,
    });
  },
  validateName(name) {
    if (!/^[_\p{L}][_\p{L}\p{Nd}]*$/u.test(name) || name === '_' || keywords.has(name))
      return { code: 'invalid_name', message: 'Choose a valid nonreserved Go identifier.' };
  },
  checkOccurrence({ selected, source, occurrence, target, files, newName }) {
    const oldName = simpleQualifiedName(target) ?? '';
    if (
      selected &&
      hidesExportFromPackage({
        oldName,
        newName,
        declaring: files.get(target.filePath),
        user: source,
      })
    )
      return {
        code: 'invalid_name',
        message: `Go exports an identifier only when it begins with a Unicode uppercase letter; ${newName} would hide ${oldName} from ${source.path}:${occurrence.range.startLine}, outside its declaring package.`,
      };
  },
  parseSource: async (input) => withLexicalClaims(await parseSource(input)),
};
