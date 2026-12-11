import fs from 'fs';
import path from 'path';

const styles = fs.readFileSync(path.resolve(__dirname, 'studentprogress.css'), 'utf8');

const extractBlock = (source, openingBraceIndex) => {
  if (openingBraceIndex < 0) return '';
  let depth = 1;
  for (let index = openingBraceIndex + 1; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) return source.slice(openingBraceIndex + 1, index);
  }
  return '';
};

const ruleBody = (source, selector) => {
  const selectorIndex = source.indexOf(selector);
  return selectorIndex < 0 ? '' : extractBlock(source, source.indexOf('{', selectorIndex));
};

const containerBody = (minWidth) => {
  const marker = `@container grounded-ai-quest-insights (min-width: ${minWidth}px)`;
  const markerIndex = styles.indexOf(marker);
  return markerIndex < 0 ? '' : extractBlock(styles, styles.indexOf('{', markerIndex));
};

describe('Per-Quest Evidence responsive grid', () => {
  test('spans the Student Insights layout and measures available card width', () => {
    const card = ruleBody(styles, '.grounded-ai-quest-insights {');

    expect(card).toContain('grid-column: 1 / -1');
    expect(card).toContain('width: 100%');
    expect(card).toContain('min-width: 0');
    expect(card).toContain('container-type: inline-size');
  });

  test('uses one, two, three, and four columns according to the evidence card width', () => {
    const list = ruleBody(styles, '.grounded-ai-quest-insights > ul {');
    expect(list).toMatch(/grid-template-columns:\s*repeat\(1,\s*minmax\(0,\s*1fr\)\)/);

    [
      [520, 2],
      [760, 3],
      [1000, 4],
    ].forEach(([minimumWidth, columns]) => {
      expect(containerBody(minimumWidth)).toMatch(
        new RegExp(`grid-template-columns:\\s*repeat\\(${columns},\\s*minmax\\(0,\\s*1fr\\)\\)`)
      );
    });
  });

  test('allows card text to wrap without forcing horizontal overflow', () => {
    expect(ruleBody(styles, '.grounded-ai-quest-evidence-item {')).toContain('min-width: 0');
    expect(ruleBody(styles, '.grounded-ai-quest-evidence-facts {')).toContain('min-width: 0');
    expect(styles).not.toMatch(/\.grounded-ai-quest-evidence-item[^}]*word-break:\s*break-all/s);
  });
});
