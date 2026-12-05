'use strict';

const hl = require('highlight.js/lib/core');
for (const name of ['bash', 'cpp', 'css', 'javascript', 'json', 'markdown', 'python', 'typescript', 'xml', 'yaml']) {
  hl.registerLanguage(name, require(`highlight.js/lib/languages/${name}`));
}

function highlight(text, language) {
  if (language && text.length <= 1500 && hl.getLanguage(language)) {
    return hl.highlight(text, { language, ignoreIllegals: true }).value;
  }
}

module.exports = { highlight };
