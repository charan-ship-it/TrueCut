import { describe, expect, it } from 'vitest';
import { md } from '../components/md';

describe('chat text', () => {
  it('draws a table instead of showing its marks', () => {
    const h = md("Here's the plan.\n\n| | Plan |\n|---|---|\n| **Goal** | Look it up |\n| **Style** | Flat cartoon |\n\nShould I go ahead?");
    expect(h).toBe('Here\'s the plan.<div class="mdt"><table><thead><tr><th></th><th>Plan</th></tr></thead><tbody><tr><td><b>Goal</b></td><td>Look it up</td></tr><tr><td><b>Style</b></td><td>Flat cartoon</td></tr></tbody></table></div>Should I go ahead?');
  });
  it('copes with uneven rows, alignment marks and an escaped bar', () => {
    const h = md('a | b\n:--|--:\n1\\|2 | 3 | 4\n5 |');
    expect(h).toContain('<td>1|2</td><td>3</td><td>4</td>'); expect(h).toContain('<td>5</td><td></td><td></td>'); expect(h).not.toContain('--');
  });
  it('leaves ordinary text alone, bars included, and never lets HTML through', () => {
    expect(md('one\n\n**two** | `three`\nfour')).toBe('one\n\n<b>two</b> | <span class="tc">three</span>\nfour');
    expect(md('| a |\n|---|\n| <img src=x onerror=1> |')).toContain('<td>&lt;img src=x onerror=1&gt;</td>');
  });
});
