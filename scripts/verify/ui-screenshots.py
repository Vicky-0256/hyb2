#!/usr/bin/env python3
"""Before/after screenshots of HYB2 Web Lite with the included ZIKV example loaded.

Usage (from the repository root):
    pip install playwright && python -m playwright install chromium
    python scripts/verify/ui-screenshots.py --out /tmp/shots/before
    python scripts/verify/ui-screenshots.py --out /tmp/shots/after --pages landing,overview,compare --modes desk,mob

Serves ./web on a local port, clicks "Try example", waits until the example's Compare
files are loaded, runs the differential test and the folding energies on the Compare
page (so panels A, D-G and the report's figure panels are filled; --no-tests skips
this), then captures each page as <mode>_<page>.png (viewport) and
<mode>_<page>_full.png (full page) once its data has arrived.
Also prints any page whose document is wider than the viewport (horizontal overflow).
Folding energies need the ViennaRNA build in web/vendor/viennarna (not in git); without
it they are skipped with a warning.

Page "structure-result" swaps both folding workers for scripts/verify/ui-fake-structure-worker.js
(screenshots only; the app never loads it), sets Evidence "Guided by HYB chimeras", Regions
"One region" and Algorithm CPLfold on region 1-201, clicks the
capacity test and Predict, saves <mode>_structure-result_landing-view.png as the page
stands when the result arrives, then the usual shots, and prints the layout metrics
capacity_top, diagram_top, diagram_w and candidates_overflow (px).
"""
import argparse
import functools
import http.server
import os
import threading

from playwright.sync_api import sync_playwright

PAGES = ["landing", "prepared", "overview", "interactions", "contact-map", "viewpoint",
         "region", "compare", "structure", "structure-result", "report"]
FAKE_WORKER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ui-fake-structure-worker.js")
MODES = {
    "desk": {"viewport": {"width": 1440, "height": 900}},
    "mob": {"viewport": {"width": 390, "height": 844}, "is_mobile": True, "has_touch": True, "device_scale_factor": 2},
    "dark": {"viewport": {"width": 1440, "height": 900}, "color_scheme": "dark"},
}


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


class PreviewServer(http.server.ThreadingHTTPServer):
    # Chromium opens several connections at once for the app's scripts and CSS.
    request_queue_size = 128


def serve(root):
    handler = functools.partial(QuietHandler, directory=root)
    httpd = PreviewServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, "http://127.0.0.1:%d/" % httpd.server_address[1]


def wait_ready(page, timeout=90000):
    # the page has drawn its data: no refresh in progress, no comparison progress bar,
    # and (Report page) no step still being prepared
    page.wait_for_function("""() => {
        if (document.querySelector('.is-refreshing-data')) return false;
        if ([...document.querySelectorAll('[data-comparison-progress]')].some(n => !n.hidden)) return false;
        if (document.querySelector('[data-status="pending"], [data-status="running"]')) return false;
        return true;
    }""", timeout=timeout)
    page.wait_for_timeout(600)


def check_example_scopes(page):
    buttons = page.locator('.condition-groups button')
    selected = page.locator('.condition-groups [aria-pressed=true]')
    assert '57,355' in selected.filter(has_text='ZAFR').inner_text()
    assert '76,102' in buttons.filter(has_text='ZASI').inner_text()
    original = page.viewport_size
    page.set_viewport_size(MODES['mob']['viewport'])
    wait_ready(page)
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    page.set_viewport_size(original)
    page.evaluate("location.hash = '#/workspace/contact-map'")
    scope = page.locator('[data-contact-scope]')
    picker = page.locator('#analysis-scope-map')
    picker.wait_for()
    choices = picker.locator('option').all_text_contents()
    assert len(choices) == 7 and choices == page.locator('#analysis-scope option').all_text_contents()
    picker.select_option(label='ZASI_REP3')
    scope.filter(has_text='ZASI_REP3 only').wait_for()
    assert page.locator('#analysis-scope option:checked').text_content() == 'ZASI_REP3'
    picker.select_option(label='All 4 samples merged')
    scope.filter(has_text='4 samples merged').wait_for()
    for label, samples, genome in [('ZASI', 'ZASI_REP2, ZASI_REP3', 'FrenchPolynesian'),
                                   ('ZAFR', 'ZAFR_REP1, ZAFR_REP2', 'African')]:
        scope.wait_for()
        buttons.filter(has_text=label).click()
        selected.filter(has_text=label).wait_for()
        wait_ready(page)
        assert samples in scope.inner_text()
        for axis in ('rnaX', 'rnaY'):
            assert genome in page.locator(f'[data-key={axis}]').first.input_value()
    page.evaluate("location.hash = '#/workspace/compare'")
    conditions = page.locator('[name=dataset-condition]')
    conditions.first.wait_for(state='attached')
    assert conditions.evaluate_all('els => els.map(e => e.value)') == list('AABB')
    page.evaluate("location.hash = '#/workspace/overview'")
    selected.filter(has_text='ZAFR').wait_for()


def run_tests(page):
    # differential test (panel A) and folding energies (F, G); the arc map and the
    # region structures (C-E) fill from the test's result.  The download buttons
    # waited for sit in closed Export menus, so they only need to be attached.
    page.evaluate("location.hash = '#/workspace/compare'")
    page.locator('[data-feature-action="deseq-run"]').wait_for(timeout=60000)
    page.locator('[data-feature-action="deseq-run"]').click()
    page.locator('[data-feature-action="deseq-export-interactions"]').wait_for(state="attached", timeout=300000)
    print("  differential test done")
    # the energy card is folded until its energies are calculated: Show it
    show = page.locator('[data-feature-action="energy-fold"][aria-expanded="false"]')
    if show.count():
        show.first.click()
    energy = page.locator('[data-feature-action="energy-run"]')
    if energy.count() and energy.first.is_enabled():
        energy.first.click()
        try:
            page.locator('[data-feature-action="energy-download-svg"]').wait_for(state="attached", timeout=180000)
            print("  folding energies done")
        except Exception as error:
            raise RuntimeError("Folding energies did not finish (is web/vendor/viennarna built?)") from error
    else:
        raise RuntimeError("Folding energies not available")


def reveal(page):
    # landing cards animate in on scroll; walk the page once so full-page shots show them
    height = page.evaluate("document.documentElement.scrollHeight")
    for _ in range(0, height, 300):
        page.mouse.wheel(0, 300)
        page.wait_for_timeout(80)
    page.wait_for_timeout(800)
    page.evaluate("window.scrollTo({ top: 0, left: 0, behavior: 'instant' })")
    page.wait_for_timeout(300)


def structure_result(page, out, mode):
    page.evaluate("location.hash = '#/workspace/structure'")
    page.locator('[data-key="stepAlgorithm"]').wait_for(timeout=60000)
    # the three setup steps: guided by the HYB chimeras, one region, CPLfold
    for key, value in (("stepEvidence", "guided"), ("stepRegions", "one"), ("stepAlgorithm", "cplfold")):
        page.locator('select[data-key="%s"]' % key).select_option(value)
        page.wait_for_timeout(400)
    for key, value in (("start", "1"), ("end", "201")):
        field = page.locator('input[data-key="%s"]' % key)
        if field.count():
            field.first.fill(value)
            field.first.press("Tab")
            page.wait_for_timeout(300)
    page.evaluate("window.scrollTo({ top: 0, left: 0, behavior: 'instant' })")
    metrics = {"capacity_top": page.evaluate("""() => {
        const n = document.querySelector('.structure-capacity-strip, [data-feature-action="probe-cplfold-capacity"]');
        return n ? Math.round(n.getBoundingClientRect().top + scrollY) : -1; }""")}
    page.locator('[data-feature-action="probe-cplfold-capacity"]').first.evaluate("b => b.click()")
    page.wait_for_function("""() => { const b = document.querySelector('[data-feature-action="predict-structure"]');
        return b && !b.disabled; }""", timeout=60000)
    page.locator('[data-feature-action="predict-structure"]').first.evaluate("b => b.click()")
    page.locator("[data-structure-diagram] svg, [data-structure-diagram] .forna-structure-mount").first.wait_for(state="attached", timeout=60000)
    page.wait_for_timeout(1200)
    page.screenshot(path=os.path.join(out, "%s_structure-result_landing-view.png" % mode))
    metrics.update(page.evaluate("""() => {
        const d = document.querySelector('[data-structure-diagram]');
        const t = document.querySelector('.cplfold-candidate-table');
        const w = t && t.closest('.data-table-wrap');
        return {
          diagram_top: d ? Math.round(d.getBoundingClientRect().top + scrollY) : -1,
          diagram_w: d ? Math.round(d.getBoundingClientRect().width) : -1,
          candidates_overflow: w ? w.scrollWidth - w.clientWidth : -1
        }; }"""))
    print("  %s/structure-result metrics: %s" % (mode, " ".join("%s=%s" % kv for kv in metrics.items())))
    page.evaluate("window.scrollTo({ top: 0, left: 0, behavior: 'instant' })")
    page.wait_for_timeout(300)
    shoot(page, out, mode, "structure-result")


def shoot(page, out, mode, name):
    page.screenshot(path=os.path.join(out, "%s_%s.png" % (mode, name)))
    page.screenshot(path=os.path.join(out, "%s_%s_full.png" % (mode, name)), full_page=True)
    overflow = page.evaluate("document.documentElement.scrollWidth - window.innerWidth")
    if overflow > 0:
        print("  ! %s/%s: horizontal overflow %dpx" % (mode, name, overflow))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", required=True)
    parser.add_argument("--pages", default=",".join(PAGES))
    parser.add_argument("--modes", default="desk,mob,dark")
    parser.add_argument("--web", default=os.path.join(os.path.dirname(__file__), "..", "..", "web"))
    parser.add_argument("--no-tests", action="store_true", help="do not run the differential test and folding energies")
    args = parser.parse_args()
    wanted = args.pages.split(",")
    os.makedirs(args.out, exist_ok=True)
    httpd, base = serve(os.path.abspath(args.web))
    errors = []
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for mode in args.modes.split(","):
            context = browser.new_context(**MODES[mode])
            if "structure-result" in wanted:
                fake = open(FAKE_WORKER, "rb").read()
                for pattern in ("**/structure.worker.js*", "**/cplfold.worker.mjs*"):
                    context.route(pattern, lambda route: route.fulfill(body=fake, content_type="text/javascript"))
            page = context.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("requestfailed", lambda r: errors.append(f"{r.url}: {r.failure}")
                    if r.resource_type in ("script", "stylesheet") else None)
            page.on("response", lambda r: errors.append(f"{r.url}: HTTP {r.status}")
                    if r.status >= 400 and r.request.resource_type in ("script", "stylesheet") else None)
            page.goto(base, wait_until="networkidle")
            page.wait_for_timeout(800)
            if "landing" in wanted:
                reveal(page)
                shoot(page, args.out, mode, "landing")
            if not set(wanted) - {"landing"}:
                context.close()
                continue
            page.get_by_role("button", name="Try example").click()
            page.get_by_role("button", name="Enter analysis").wait_for(timeout=120000)
            # the replicates and arc map files load after the primary file
            page.get_by_text("Compare page ready", exact=False).wait_for(timeout=180000)
            if "prepared" in wanted:
                page.wait_for_timeout(600)
                shoot(page, args.out, mode, "prepared")
            page.get_by_role("button", name="Enter analysis").click()
            page.wait_for_timeout(1500)
            if mode == "desk" and "contact-map" in wanted:
                check_example_scopes(page)
            if not args.no_tests and set(wanted) & {"compare", "report"}:
                run_tests(page)
            for name in wanted:
                if name in ("landing", "prepared"):
                    continue
                if name == "structure-result":
                    try:
                        structure_result(page, args.out, mode)
                        print("%s/%s ok" % (mode, name))
                    except Exception as error:
                        errors.append(f"{mode}/structure-result failed: {error}")
                        shoot(page, args.out, mode, "structure-failed")
                    continue
                page.evaluate("location.hash = '#/workspace/%s'" % name)
                page.wait_for_timeout(500)
                try:
                    wait_ready(page)
                except Exception as error:
                    errors.append(f"{mode}/{name} still loading: {error}")
                page.evaluate("window.scrollTo({ top: 0, left: 0, behavior: 'instant' })")
                shoot(page, args.out, mode, name)
                print("%s/%s ok" % (mode, name))
            context.close()
        browser.close()
    httpd.shutdown()
    httpd.server_close()
    if errors:
        raise SystemExit("page errors:\n  " + "\n  ".join(errors[:20]))


if __name__ == "__main__":
    main()
