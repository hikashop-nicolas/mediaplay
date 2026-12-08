// Coming back to a place, chapters, lyrics, subtitle timing, deinterlacing.

const DIR = "test-corpus/everyday/";
const open = (...files: string[]) => cy.get("#file").selectFile(files.map((f) => DIR + f), { force: true });
const media = (sel: string) => cy.get<HTMLMediaElement>(`#player ${sel}`, { timeout: 20000 });
const ready = (sel: string) => media(sel).should((e) => expect(e[0]!.readyState).to.be.gte(2));
const at = (sel: string, lo: number, hi: number) => media(sel).should((e) => expect(e[0]!.currentTime).to.be.within(lo, hi));
/** How combed a picture is: neighbours differing more than lines two apart. */
const comb = (src: CanvasImageSource, w: number, h: number) => {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d")!;
  g.drawImage(src, 0, 0);
  const d = g.getImageData(0, 0, w, h).data;
  let n = 0;
  for (let y = 1; y < h - 1; y++)
    for (let x = 0; x < w; x += 3) {
      const p = (k: number) => d[((y + k) * w + x) * 4 + 1]!;
      const a = p(0) - p(-1);
      const b = p(0) - p(1);
      if (a * b > 900) n++;
    }
  return n;
};

describe("everyday playback", () => {
  beforeEach(() => cy.visit("/"));

  it("comes back to a long film, and starts over on request", () => {
    open("film.mkv");
    ready("video").then((e) => { e[0]!.currentTime = 400; });
    at("video", 399, 410);
    cy.wait(500);
    cy.visit("/");
    open("film.mkv");
    at("video", 398, 412);
    cy.get(".ot-media-toast").should("contain.text", "6:4").find("button").click();
    at("video", 0, 5);
  });

  it("does not come back to a song", () => {
    open("song.mp3");
    ready("audio").then((e) => { e[0]!.currentTime = 12; });
    cy.wait(600);
    cy.visit("/");
    open("song.mp3");
    ready("audio");
    at("audio", 0, 5);
  });

  for (const [file, sel] of [["film.mkv", "video"], ["book.m4b", "audio"], ["book.opus", "audio"], ["book.mp3", "audio"]] as const)
    it(`lists the chapters of ${file}`, () => {
      open(file);
      ready(sel).then((e) => e[0]!.pause());
      cy.get(".ot-media-tick").should("have.length", 2);
      cy.get('[aria-label="Chapters"]').click();
      cy.get(".ot-media-menu:visible button").should("have.length", 3).eq(1).should("contain.text", "Deuxième partie").click();
      at(sel, 299, 302);
      cy.get("body").trigger("keydown", { key: "PageDown", force: true });
      at(sel, 699, 702);
      cy.get("body").trigger("keydown", { key: "PageUp", force: true });
      at(sel, 299, 302);
    });

  it("shows the lyrics beside a song, follows them, and seeks to a line", () => {
    open("song.mp3", "song.lrc");
    ready("audio").then((e) => { e[0]!.pause(); e[0]!.currentTime = 8.5; });
    cy.get(".ot-media-lyrics button").should("have.length", 5);
    cy.get('.ot-media-lyrics [aria-current="true"]').should("have.text", "Second line");
    cy.get(".ot-media-lyrics button").eq(3).click();
    at("audio", 11.9, 12.6);
    cy.get('.ot-media-lyrics [aria-current="true"]').should("have.text", "The chorus");
    cy.get("body").trigger("keydown", { key: "c", force: true });
    cy.get(".ot-media-lyrics").should("not.be.visible");
  });

  it("shows lyrics over a video, and shifts them", () => {
    open("clip.mp4", "clip.lrc");
    ready("video").then((e) => { e[0]!.pause(); e[0]!.currentTime = 4.4; });
    const text = () => media("video").then((e) => [...e[0]!.textTracks].flatMap((t) => [...(t.activeCues ?? [])]).map((c) => (c as VTTCue).text).join());
    cy.wait(500);
    text().should("equal", "First line");
    for (let i = 0; i < 2; i++) cy.get("body").trigger("keydown", { key: "g", force: true });
    cy.get(".ot-media-rate").should("contain.text", "-0.2");
    media("video").then((e) => { e[0]!.currentTime = 4.41; });
    cy.wait(500);
    text().should("equal", "The chorus");
    cy.get('[aria-label="Subtitles"]').click();
    cy.get('[aria-label="Show later"]').click().click();
    cy.get(".ot-media-step span").should("contain.text", "0.0");
  });

  it("deinterlaces a video the browser plays, and lets go when told", () => {
    open("interlaced.mp4");
    ready("video");
    cy.get("canvas.ot-media-deint", { timeout: 10000 }).should("be.visible");
    media("video").then((e) => e[0]!.pause());
    cy.wait(500);
    cy.get<HTMLCanvasElement>("canvas.ot-media-deint").then((c) =>
      media("video").then((v) => {
        const before = comb(v[0] as HTMLVideoElement, 720, 576);
        const after = comb(c[0]!, 720, 576);
        cy.log(`combed ${before} -> ${after}`);
        expect(before).to.be.greaterThan(5000);
        expect(after).to.be.lessThan(before / 20);
      }),
    );
    cy.get('[aria-label="Speed"]').click();
    cy.get(".ot-media-menu:visible button").contains("Off").click();
    cy.get("canvas.ot-media-deint").should("not.be.visible");
    cy.window().then((w) => w.localStorage.removeItem("mediaplay.deinterlace"));
  });

  it("leaves a progressive one alone", () => {
    open("progressive.mp4");
    ready("video");
    cy.wait(3000);
    cy.get("canvas.ot-media-deint").should("not.exist");
  });

  it("deinterlaces what we decode ourselves", () => {
    open("interlaced.vob");
    const C = "canvas.ot-media-canvas";
    ready(C).then((e) => (e[0] as HTMLMediaElement).play());
    cy.wait(2500);
    media(C).then((e) => e[0]!.pause());
    const off = (mode: string) => {
      cy.get('[aria-label="Speed"]').click();
      cy.get(".ot-media-menu:visible button").contains(mode).click();
      cy.wait(800);
      return media(C).then((e) => comb(e[0] as unknown as HTMLCanvasElement, 720, 576));
    };
    media(C).then((e) => { e[0]!.currentTime = 2; });
    cy.wait(800);
    off("Automatic").then((clean) => off("Off").then((raw) => { cy.log(`${raw} -> ${clean}`); expect(raw).to.be.greaterThan(5000); expect(clean).to.be.lessThan(raw / 20); }));
  });

  it("stops and lets go of a file that is closed", () => {
    open("clip.mp4");
    ready("video").then((e) => {
      const old = e[0]!;
      open("song.mp3");
      ready("audio");
      cy.wrap(null).should(() => {
        expect(old.paused).to.equal(true);
        expect(old.getAttribute("src")).to.equal(null);
        expect(old.readyState).to.equal(0);
      });
      // Whatever still holds it (a late conversion, a track switch) has nothing left to play.
      cy.then(() => void old.play().catch(() => undefined));
      cy.wait(800).then(() => expect(old.currentTime).to.equal(0));
    });
  });
});
