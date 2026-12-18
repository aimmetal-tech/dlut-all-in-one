// Run inside a logged-in Tabbit task on the local experiment instance.
async function verifyAgentTurn(sample) {
  const composer = page.getByRole("textbox", { name: "向智能助手提问" });
  if (!sample.parent && new URL(page.url()).searchParams.get("conversation") !== "new") {
    const newConversation = page.getByRole("button", { name: "新对话" });
    if (await newConversation.count()) await newConversation.click();
  }
  await composer.fill(sample.question);
  const response = page.waitForResponse(
    (event) => event.request().method() === "POST" && new URL(event.url()).pathname.endsWith("/turns"),
    { timeout: 15000 },
  );
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const stream = await response;
  const events = (await stream.text()).trim().split("\n").map(JSON.parse);
  const terminal = events.at(-1);
  const answer = events.filter((event) => event.data?.type === "delta").map((event) => event.data.text).join("");
  const sources = (terminal.data?.sources ?? []).map((source) => ({
    key: source.href.replace(/^\/notices\//, ""),
    number: source.number,
    title: source.title,
    files: source.files.map((file) => file.name),
  }));
  const done = terminal.errcode === 0 && terminal.data?.type === "done";
  const facts = sample.facts.map((fact) => new RegExp(fact, "i").test(answer.normalize("NFKC")));
  const citations = sample.sources.length > 0
    ? sample.sources.every((group) => sources.some((source) => group.includes(source.key)))
    : sources.length === 0;
  const conversation = new URL(stream.url()).pathname.split("/").at(-2);
  const ui = {};
  const errors = [];
  if (done) {
    const storage = await page.fetch(`/api/v1/agent/conversations/${conversation}`, { as: "json" });
    const turns = storage.json?.data?.turns ?? [];
    const anchors = terminal.data.citationAnchors;
    ui.saved = storage.ok && storage.json.data.revision === terminal.data.revision
      && turns.at(-1)?.question === sample.question && turns.at(-1)?.answer === answer
      && JSON.stringify(turns.at(-1)?.citationAnchors) === JSON.stringify(anchors);
    try {
      if (sample.id === "E01" || sample.file) {
        const citation = sources.find((source) => sample.sources[0].includes(source.key));
        if (!citation) throw new Error("回答缺少预期引用");
        const anchorName = `引用 ${citation.number}，${citation.title}`;
        if (anchors) {
          await page.getByRole("button", { name: anchorName, exact: true }).last().click();
        } else {
          await page.getByRole("list", { name: "引用通知" }).last().getByRole("button", { name: citation.title }).click();
        }
        const preview = page.getByRole("complementary", { name: "通知预览" });
        await preview.getByRole("region", { name: "通知正文" }).waitFor({ timeout: 15000 });
        ui.preview = await preview.getByText(citation.title, { exact: true }).count() > 0;
        if (sample.file) {
          const attachment = preview.getByRole("link", { name: sample.file });
          const href = await attachment.getAttribute("href", { timeout: 5000 });
          ui.attachment = href?.startsWith(`/api/v1/notices/${citation.key}/attachments/`) === true;
        }
        await page.getByRole("button", { name: "关闭预览", exact: true }).click();
        if (anchors && !sample.parent) {
          await page.waitForURL((url) => url.searchParams.get("conversation") === conversation);
          await page.reload({ waitUntil: "domcontentloaded" });
          await page.getByRole("button", { name: anchorName, exact: true }).last().waitFor({ timeout: 12000 });
        }
      }
      if (sample.parent) {
        await page.waitForURL((url) => url.searchParams.get("conversation") === conversation);
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.getByText(sample.question, { exact: true }).waitFor({ timeout: 12000 });
        ui.restored = turns.length === 2 && Boolean(turns[0].question)
          && await page.getByText(turns[0].question, { exact: true }).count() > 0;
      }
    } catch (error) {
      errors.push(String(error).split("\n")[0]);
    }
  }
  const requiredUi = ui.saved && (sample.parent ? ui.restored : true)
    && (sample.id === "E01" || sample.file ? ui.preview : true) && (sample.file ? ui.attachment : true);
  return {
    id: sample.id, question: sample.question, answer, sources, conversation,
    eventTypes: events.map((event) => event.data?.type ?? `error:${event.errcode}`),
    steps: events.filter((event) => event.data?.type === "step").map((event) => event.data.step.tool),
    http: stream.status(), businessCode: terminal.errcode, done, facts, citations, ui, errors,
    passed: Boolean(done && answer && facts.every(Boolean) && citations && requiredUi),
  };
}
