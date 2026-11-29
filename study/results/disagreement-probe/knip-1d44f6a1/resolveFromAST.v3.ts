const resolveFromAST: ResolveFromAST = (program, { configFileDir }) => {
  const pageExtensions = new Set<string>();
  const loaders = new Set<string>();
  const aliasTargets = new Set<string>();
  const collectLoaders = (node: Expression | SpreadElement | null) => {
    if (node?.type === 'ArrayExpression') {
      for (const element of node.elements) collectLoaders(element);
    } else {
      const loader = getStringValue(node) ?? getStringValue(findProperty(node, 'loader'));
      if (loader) loaders.add(loader);
      const nested = findProperty(node, 'loaders');
      if (nested?.type === 'ArrayExpression') collectLoaders(nested);
    }
  };
  const collectAliasTargets = (node: Expression | SpreadElement | null) => {
    if (node?.type === 'ArrayExpression') {
      for (const element of node.elements) collectAliasTargets(element);
    } else if (node?.type === 'ObjectExpression') {
      for (const prop of node.properties) {
        if (prop.type === 'Property') collectAliasTargets(prop.value);
      }
    } else {
      const target = getStringValue(node);
      if (target) aliasTargets.add(target);
    }
  };

  const visitor = new Visitor({
    ObjectExpression(node) {
      for (const extension of getPropertyValues(node, 'pageExtensions')) pageExtensions.add(extension);
      const turbopack = findProperty(node, 'turbopack');
      const rules = findProperty(turbopack, 'rules');
      if (rules?.type === 'ObjectExpression') {
        for (const rule of rules.properties) {
          if (rule.type === 'Property') collectLoaders(rule.value);
        }
      }
      const resolveAlias = findProperty(turbopack, 'resolveAlias');
      if (resolveAlias?.type === 'ObjectExpression') {
        for (const alias of resolveAlias.properties) {
          if (alias.type === 'Property') collectAliasTargets(alias.value);
        }
      }
    },
  });
  visitor.visit(program);

  const extensions = pageExtensions.size > 0 ? [...pageExtensions] : defaultPageExtensions;
  const patterns = [...getEntryFilePatterns(extensions, configFileDir), 'next-env.d.ts'];
  const inputs = patterns.map(id => toProductionEntry(join(configFileDir, id)));
  for (const loader of loaders) inputs.push(toDeferResolve(loader));
  for (const target of aliasTargets) inputs.push(toDeferResolve(target));
  return inputs;
};
