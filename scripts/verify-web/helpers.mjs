import assert from 'node:assert/strict';

export async function assertTagPickerGeometry(
  page,
  label,
  inputTestId,
  dropdownTestId,
  expectHorizontalRow = false,
) {
  const input = page.locator(`[data-testid="${inputTestId}"]`);
  const dropdown = page.locator(`[data-testid="${dropdownTestId}"]`);
  const wrap = input.locator('..');
  await input.scrollIntoViewIfNeeded();
  await dropdown.waitFor({ timeout: 5000 });
  const inputBox = await input.boundingBox();
  const wrapBox = await wrap.boundingBox();
  const dropdownBox = await dropdown.boundingBox();
  assert.ok(
    inputBox && wrapBox && dropdownBox,
    `${label}: missing boundingBox input=${JSON.stringify(inputBox)} wrap=${JSON.stringify(wrapBox)} dropdown=${JSON.stringify(dropdownBox)}`,
  );
  assert.ok(
    inputBox.height > 0 && inputBox.height < 60,
    `${label}: expected inputBox.height < 60, got ${inputBox.height}`,
  );
  assert.ok(
    Math.abs(wrapBox.height - inputBox.height) <= 4,
    `${label}: expected .comboboxWrap height (${wrapBox.height}) to match inputBox.height (${inputBox.height}) within 4px`,
  );
  const dropdownMeta = await dropdown.evaluate((el) => {
    const dr = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const clippingAncestors = [];
    let cur = el.parentElement;
    while (cur && cur !== document.documentElement) {
      const acs = getComputedStyle(cur);
      const clipsY = ['hidden', 'clip', 'auto', 'scroll'].includes(acs.overflowY);
      const clipsX = ['hidden', 'clip', 'auto', 'scroll'].includes(acs.overflowX);
      if (clipsY || clipsX) {
        const ar = cur.getBoundingClientRect();
        if (
          (clipsY && (dr.top < ar.top - 0.5 || dr.bottom > ar.bottom + 0.5)) ||
          (clipsX && (dr.left < ar.left - 0.5 || dr.right > ar.right + 0.5))
        ) {
          clippingAncestors.push({ tag: cur.tagName, className: String(cur.className) });
        }
      }
      cur = cur.parentElement;
    }
    return {
      parentIsBody: el.parentElement === document.body,
      position: cs.position,
      scrollHeight: el.scrollHeight,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      clippingAncestors,
    };
  });
  assert.equal(dropdownMeta.parentIsBody, true, `${label}: expected TagPicker dropdown portaled to document.body`);
  assert.equal(dropdownMeta.position, 'fixed', `${label}: expected TagPicker dropdown position: fixed`);
  assert.equal(
    dropdownMeta.clippingAncestors.length,
    0,
    `${label}: expected zero clipping ancestors, got ${JSON.stringify(dropdownMeta.clippingAncestors)}`,
  );
  assert.ok(
    dropdownBox.y >= 4 && dropdownBox.y + dropdownBox.height <= dropdownMeta.viewportHeight - 4,
    `${label}: expected dropdown inside viewport height (${dropdownMeta.viewportHeight}), got y=${dropdownBox.y} h=${dropdownBox.height}`,
  );
  const spaceBelow = Math.max(0, dropdownMeta.viewportHeight - (inputBox.y + inputBox.height + 12));
  const spaceAbove = Math.max(0, inputBox.y - 12);
  const expectedMinHeight = Math.min(dropdownMeta.scrollHeight, 240, Math.max(spaceBelow, spaceAbove));
  assert.ok(
    dropdownBox.height >= expectedMinHeight - 4,
    `${label}: expected unclipped dropdown height >= ${expectedMinHeight - 4} (scrollHeight=${dropdownMeta.scrollHeight}), got ${dropdownBox.height}`,
  );
  assert.ok(
    Math.abs(dropdownBox.x - inputBox.x) <= 4 && Math.abs(dropdownBox.width - inputBox.width) <= 4,
    `${label}: expected dropdown x/width (${dropdownBox.x}, ${dropdownBox.width}) to align with input (${inputBox.x}, ${inputBox.width})`,
  );
  const hugsBelow = Math.abs(dropdownBox.y - (inputBox.y + inputBox.height + 4)) <= 4;
  const hugsAbove = Math.abs((dropdownBox.y + dropdownBox.height + 4) - inputBox.y) <= 4;
  assert.ok(
    hugsBelow || hugsAbove,
    `${label}: expected dropdown (y=${dropdownBox.y}, h=${dropdownBox.height}) to hug input (y=${inputBox.y}, h=${inputBox.height}) below or above within 4px`,
  );
  const wrapStyle = await wrap.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { flexGrow: cs.flexGrow, flexShrink: cs.flexShrink, flexBasis: cs.flexBasis };
  });
  if (expectHorizontalRow) {
    assert.equal(wrapStyle.flexGrow, '1', `${label}: expected horizontal flexGrow=1, got ${JSON.stringify(wrapStyle)}`);
    assert.equal(wrapStyle.flexShrink, '1', `${label}: expected horizontal flexShrink=1, got ${JSON.stringify(wrapStyle)}`);
    assert.equal(wrapStyle.flexBasis, '260px', `${label}: expected horizontal flexBasis=260px, got ${JSON.stringify(wrapStyle)}`);
    assert.ok(
      wrapBox.width >= 260 && inputBox.width >= 260,
      `${label}: expected horizontal width >= 260, got wrap=${wrapBox.width} input=${inputBox.width}`,
    );
  } else {
    assert.notEqual(
      wrapStyle.flexBasis,
      '260px',
      `${label}: column .comboboxWrap must not inherit 260px flexBasis`,
    );
  }
}

export async function openMediaLibrarySettings(page) {
  const pluginsBtn = page.locator('button[aria-label="Plugins"], button[aria-label="插件"]').first();
  await pluginsBtn.click({ force: true });
  const settingsRoot = page.locator('[data-testid="media-library-settings-page"]');
  if (await settingsRoot.isVisible().catch(() => false)) {
    return;
  }
  const pkgRowBtn = page.locator(
    'li[data-plugin-package="@deepseek-ai/dsh-experimental-media-library"] button[type="button"]:not([role="switch"])',
  ).first();
  if (await pkgRowBtn.isVisible().catch(() => false)) {
    await pkgRowBtn.click();
  } else {
    await pkgRowBtn.waitFor({ timeout: 10000 });
    await pkgRowBtn.click();
  }
  await page.locator('div[data-plugin-detail="@deepseek-ai/dsh-experimental-media-library"]').waitFor({ timeout: 10000 });
  const configRowBtn = page.locator(
    'li[data-plugin-row$="media-library"] button[type="button"]:not([role="switch"])',
  ).first();
  await configRowBtn.waitFor({ timeout: 10000 });
  await configRowBtn.click();
  await settingsRoot.waitFor({ timeout: 10000 });
}
