// @ts-check
import path from 'node:path';

/**
 * @fileoverview Require a file name to match its primary exported class or type.
 */

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    docs: {
      description: 'Require a file name to match its primary exported class or type',
      category: 'Best Practices',
      recommended: true,
    },
    messages: {
      fileNameMatchesPrimaryExport: 'Rename this file to "{{expectedFileName}}" to match {{exportName}}.',
    },
    schema: [],
  },

  create(context) {
    const exportedBindings = [];

    /**
     * @param {import('estree').Node} declaration
     */
    function addExportedDeclaration(declaration) {
      if (
        'id' in declaration &&
        declaration.id &&
        declaration.id.type === 'Identifier' &&
        (declaration.type === 'ClassDeclaration' ||
          declaration.type === 'TSInterfaceDeclaration' ||
          declaration.type === 'TSTypeAliasDeclaration' ||
          declaration.type === 'TSEnumDeclaration')
      ) {
        exportedBindings.push(declaration);
      } else if (declaration.type === 'VariableDeclaration') {
        exportedBindings.push(...declaration.declarations.map(() => undefined));
      } else {
        exportedBindings.push(undefined);
      }
    }

    /**
     * @param {import('estree').ExportNamedDeclaration} node
     */
    function addExportNamedDeclaration(node) {
      if (node.declaration) {
        addExportedDeclaration(node.declaration);
      } else {
        exportedBindings.push(...node.specifiers.map(() => undefined));
      }
    }

    /**
     * @param {string} name
     */
    function toSnakeCase(name) {
      return name
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
        .toLowerCase();
    }

    return {
      ExportNamedDeclaration(node) {
        addExportNamedDeclaration(node);
      },

      ExportAllDeclaration() {
        exportedBindings.push(undefined);
      },

      'Program:exit'() {
        const primaryExport = exportedBindings.length === 1 ? exportedBindings[0] : undefined;

        if (!primaryExport || !primaryExport.id || primaryExport.id.type !== 'Identifier') {
          return;
        }

        const filename = context.filename;
        const extension = path.extname(filename);
        const exportName = primaryExport.id.name;
        const expectedFileName = `${toSnakeCase(exportName)}${extension}`;
        const acceptedFileNames = new Set([
          expectedFileName,
          `index${extension}`,
          `main${extension}`,
          `types${extension}`,
        ]);
        if (exportName.endsWith('Contract') && exportName.length > 'Contract'.length) {
          acceptedFileNames.add(`${toSnakeCase(exportName.slice(0, -'Contract'.length))}${extension}`);
        }
        if (!acceptedFileNames.has(path.basename(filename))) {
          context.report({
            node: primaryExport,
            messageId: 'fileNameMatchesPrimaryExport',
            data: { expectedFileName, exportName },
          });
        }
      },
    };
  },
};
