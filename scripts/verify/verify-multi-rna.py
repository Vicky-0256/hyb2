"""Exercise real multi-FASTA folds and ordinary HYB imports in a browser."""
import argparse
import re
import runpy
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ui = runpy.run_path(str(Path(__file__).with_name('ui-screenshots.py')))


def upload(name, text):
    return {'name': name, 'mimeType': 'text/plain', 'buffer': text.encode()}


def sample(name, pairs):
    rows = [f'r{i}_1\tGCGCGCAAAAGCGCGC\t.\t{x}\t1\t8\t1\t8\t1e-6\t{y}\t9\t16\t9\t16\t1e-6\t{count}'
            for i, (x, y, count) in enumerate(pairs)]
    return upload(name + '.hyb', '\n'.join(rows) + '\n')


def capture(page, path):
    ui['wait_ready'](page)
    page.locator('#toast.is-visible').wait_for(state='detached')
    page.wait_for_timeout(300)
    page.screenshot(path=path)


def standalone(page, out):
    text = ''.join(f'>seq_{i}\nGCGCGCAAAAGCGCGC\n' for i in range(49999)) + '>target_49999\nGGGGAAAACCCC\n'
    page.locator('#fasta-file-input').set_input_files(upload('reference.fa', text))
    page.locator('[data-action=fold-fasta]').click()
    rna = page.locator('[data-feature=structure-control][data-key=rna]')
    rna.wait_for()
    expect(page.locator('[data-key=stepEvidence]')).to_have_value('sequence')
    rna.fill('target_49')
    rna.press('Tab')
    expect(rna).to_have_value(re.compile('target_49999'))
    expect(page.locator('[data-key=end]').first).to_have_value('12')
    capture(page, out / 'sequence.png')
    page.locator('[data-feature-action=predict-structure]').click()
    page.locator('[data-structure-diagram]').first.wait_for(timeout=90000)
    sequence = page.locator('.structure-alignment .seq-text').first.text_content()
    assert ''.join(sequence.split()) == 'GGGGAAAACCCC', sequence
    capture(page, out / 'fold.png')
    page.locator('[data-action=open-files]:visible').first.click()
    page.locator('#fasta-file-input').set_input_files(upload('updated.fa', '>updated\nGCGCGCAAAAGCGCGC\n'))
    expect(rna).to_have_value(re.compile('updated'))
    expect(page.locator('[data-structure-diagram]')).to_have_count(0)
    page.locator('[data-action=open-files]:visible').first.click()
    page.locator('#hyb-file-input').set_input_files(sample('added', [('updated', 'updated', 1)]))
    page.get_by_role('button', name='Enter analysis').click()
    page.get_by_text('1 of 1 HYB RNA', exact=False).first.wait_for()


def ordinary(page, out):
    ab = ('alpha', 'beta', 1)
    cc = ('gamma', 'gamma', 80)
    page.locator('#fasta-file-input').set_input_files(upload('reference.fa', ''.join(f'>{name}\nGCGCGCAAAAGCGCGC\n' for name in ['alpha','beta','gamma','decoy'])))
    page.locator('#hyb-file-input').set_input_files(sample('one', [cc, ab, ab]))
    page.get_by_role('button', name='Enter analysis').click()
    nav = lambda name: page.locator(f'[data-action=navigate][data-page={name}]:visible').first.click()
    nav('contact-map')
    x, y = (page.locator(f'[data-key=rna{axis}]').first for axis in 'XY')
    x.wait_for()
    assert 'alpha' in x.input_value() and 'beta' in y.input_value()
    page.locator('#comparison-file-input').set_input_files([sample('two', [cc, ab]), sample('three', [cc]), sample('four', [ab])])
    page.locator('#analysis-scope option', has_text='All 4 samples').wait_for(state='attached')
    page.locator('[data-action=open-files]:visible').first.click()
    fields = page.locator('[data-group-sample]')
    expect(fields).to_have_count(4)
    for i, name in enumerate(['Control', 'Control', 'Treated', 'Recovery']):
        fields.nth(i).fill(name)
    capture(page, out / 'conditions.png')
    page.locator('[data-action=save-groups]').click()
    page.locator('.condition-groups [aria-pressed=true]', has_text='Control').wait_for()
    assert 'alpha' in x.input_value() and 'beta' in y.input_value()
    nav('overview')
    expect(page.locator('.condition-groups button')).to_have_count(3)
    expect(page.locator('.condition-groups [aria-pressed=true]')).to_contain_text('5 records')
    expect(page.locator('.bar-row', has_text='gamma').first.locator('.bar-value')).to_have_text('2')
    capture(page, out / 'overview.png')
    page.locator('[data-action=explore-rna][data-rna=alpha]').click()
    assert 'alpha' in page.locator('[data-feature=interaction-filter][data-key=rna]').input_value()
    nav('contact-map')
    y.fill('alpha')
    y.press('Tab')
    page.locator('.condition-groups button', has_text='Recovery').click()
    ui['wait_ready'](page)
    assert 'alpha' in y.input_value()
    page.locator('.condition-groups button', has_text='Treated').click()
    page.get_by_text('No records for alpha', exact=False).first.wait_for()
    assert 'gamma' in x.input_value() and 'gamma' in y.input_value()
    capture(page, out / 'map.png')
    nav('compare')
    page.locator('[data-group-slot="1"]').select_option(label='Recovery')
    expect(page.locator('[name=dataset-label]').last).to_have_value('four')
    expect(page.locator('[name=dataset-label]')).to_have_count(3)
    assert page.locator('[name=dataset-label]').evaluate_all('els => els.map(e => e.value)') == ['one', 'two', 'four']
    capture(page, out / 'compare.png')
    page.locator('[name=dataset-condition]').last.select_option('A')
    expect(page.locator('[data-group-slot="1"]')).to_have_value('Treated')
    expect(page.locator('[name=dataset-label]')).to_have_count(4)
    page.get_by_role('button', name='Remove three.hyb').click()
    page.get_by_role('button', name='Remove sample', exact=True).click()
    expect(page.locator('[data-group-slot]')).to_have_count(0)
    expect(page.locator('[name=dataset-label]')).to_have_count(3)
    nav('structure')
    target = page.locator('[data-feature=structure-control][data-key=rna]')
    target.fill('decoy')
    target.press('Tab')
    expect(page.locator('[data-key=end]').first).to_have_value('16')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--browser', default='chromium')
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    server, base = ui['serve'](str(Path(__file__).resolve().parents[2] / 'web'))
    with sync_playwright() as pw:
        browser = getattr(pw, args.browser).launch()
        for test in [ordinary, standalone]:
            page = browser.new_page(viewport={'width': 1440, 'height': 960})
            page.set_default_timeout(15000)
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.goto(base)
            try:
                test(page, args.out)
                assert not errors, errors
                print(test.__name__, 'passed', flush=True)
            except Exception:
                print(errors, page.locator('body').inner_text()[:1500])
                page.screenshot(path=args.out / 'failure.png')
                raise
            page.close()
        browser.close()
    server.shutdown()
