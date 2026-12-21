from playwright.sync_api import sync_playwright
base = 'http://127.0.0.1:18765'
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    for width,height in [(390,844),(820,1180)]:
        ctx = browser.new_context(viewport={'width':width,'height':height}, has_touch=True, is_mobile=True, service_workers='block')
        page = ctx.new_page()
        page.goto(base + '/preview?stage=submissions&demo=1', wait_until='domcontentloaded')
        page.wait_for_selector('.film-card .poster', timeout=15000)
        poster = page.locator('.film-card .poster').first
        button = poster.locator('[data-film-details]')
        assert not button.is_visible(), 'hidden buttons must not be visible'
        poster.tap(position={'x':20,'y':20})
        assert button.is_visible(), 'first tap must reveal actions'
        assert page.locator('#movieDetailsDialog[open]').count() == 0
        page.locator('.film-card .poster').nth(1).tap(position={'x':20,'y':20})
        assert not button.is_visible(), 'opening another poster must dismiss the first'
        second = page.locator('.film-card .poster').nth(1)
        assert second.locator('[data-film-details]').is_visible()
        page.locator('h1').first.tap(force=True)
        assert not second.locator('[data-film-details]').is_visible(), 'outside tap must dismiss'
        poster.tap(position={'x':20,'y':20})
        button.tap()
        assert page.locator('#movieDetailsDialog[open]').count() == 1, 'visible action must execute'
        print(f'touch poster {width}x{height}: passed')
        ctx.close()
    ctx = browser.new_context(viewport={"width":1280,"height":900}, service_workers="block")
    page = ctx.new_page()
    page.goto(base + "/preview?stage=submissions&demo=1", wait_until="domcontentloaded")
    page.wait_for_selector(".film-card .poster")
    poster = page.locator(".film-card .poster").first
    button = poster.locator("[data-film-details]")
    assert not button.is_visible()
    poster.hover()
    assert button.is_visible()
    page.mouse.move(0,0)
    poster.focus()
    assert button.is_visible(), "keyboard focus must reveal actions"
    page.keyboard.press("Tab")
    assert button.evaluate("el => document.activeElement === el"), "action must be keyboard reachable"
    print("desktop hover and keyboard: passed")
    ctx.close()
    browser.close()
