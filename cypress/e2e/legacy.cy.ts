// AVI and WMV play: decoded by our own decoder and drawn on a canvas that stands in for the
// video element, under the same controls.

const DIR = "test-corpus/legacy/";
type Media = HTMLMediaElement & HTMLCanvasElement & { videoWidth: number };
const media = () => cy.get("#player .ot-media-canvas", { timeout: 20000 });
const open = (file: string) => {
  cy.visit("/");
  cy.get("#file").selectFile(DIR + file, { force: true });
};
const loaded = () => media().should((e) => expect((e[0] as Media).readyState).to.be.gte(2));
const m = (fn: (e: Media) => unknown) => media().then((e) => { const r = fn(e[0] as Media); return r instanceof Promise ? cy.wrap(r, { log: false, timeout: 10000 }) : undefined; });
/** The picture is not blank. */
const painted = (e: Media) => {
  const d = e.getContext("2d")!.getImageData(0, 0, e.width, e.height).data;
  let max = 0;
  for (let i = 0; i < d.length; i += 4) max = Math.max(max, d[i]!, d[i + 1]!, d[i + 2]!);
  return max;
};

describe("AVI and WMV playback", () => {
  for (const file of ["xvid-mp3.avi", "wmv2-wma.wmv", "mjpeg-pcm.avi", "silent.avi", "late-audio.avi", "mpeg1.mpg", "mpeg2.vob", "mpeg2.mts"]) {
    it(`plays ${file}`, () => {
      open(file);
      loaded();
      m((e) => {
        expect(e.videoWidth).to.equal(160);
        expect(e.duration).to.be.closeTo(4, 0.3);
        expect(painted(e)).to.be.greaterThan(100);
      });
      m((e) => e.play());
      cy.wait(1200);
      m((e) => expect(e.currentTime).to.be.within(0.6, 2.5));
      cy.get(".ot-media-clock").invoke("text").should("match", /\/ 0:0[34]/);
    });
  }

  it("plays a WMA, with our bar and the visualiser", () => {
    open("tone.wma");
    cy.get("#player canvas.ot-media-canvas", { timeout: 20000 }).should((e) => expect((e[0] as Media).readyState).to.be.gte(2));
    m((e) => e.play());
    cy.wait(1000);
    m((e) => { expect(e.currentTime).to.be.within(0.4, 2); expect(e.duration).to.be.closeTo(4, 0.3); });
    cy.get(".ot-media-bar").should("be.visible");
    m((e) => { e.currentTime = 3.5; return e.play(); });
    media().should((e) => expect((e[0] as Media).ended).to.equal(true));
  });

  it("plays a film cut in pieces as one", () => {
    cy.visit("/");
    cy.get("#file").selectFile([DIR + "VTS_01_2.VOB", DIR + "VTS_01_1.VOB"], { force: true });
    loaded();
    m((e) => { expect(e.duration).to.be.closeTo(4, 0.3); e.currentTime = 1.6; return e.play(); });
    cy.wait(1200);
    m((e) => expect(e.currentTime).to.be.within(2.2, 3.6));
  });

  it("plays music over one still picture", () => {
    open("still.vob");
    loaded();
    m((e) => { expect(painted(e)).to.be.greaterThan(100); return e.play(); });
    cy.wait(1200);
    m((e) => expect(e.currentTime).to.be.greaterThan(0.5));
  });

  it("goes on when the clock restarts", () => {
    open("restart.vob");
    loaded();
    m((e) => { expect(e.duration).to.be.within(7, 9); e.currentTime = 3.5; return e.play(); });
    cy.wait(1800);
    m((e) => { expect(e.currentTime).to.be.within(4.5, 6); expect(e.ended).to.equal(false); });
  });

  it("pauses, skips while paused, and changes speed", () => {
    open("xvid-mp3.avi");
    loaded();
    m((e) => e.play());
    cy.wait(500);
    m((e) => e.pause());
    let at = 0;
    m((e) => { at = e.currentTime; });
    cy.wait(400);
    m((e) => expect(e.currentTime).to.equal(at));
    m((e) => new Promise((r) => { e.addEventListener("seeked", r, { once: true }); e.currentTime = 2.5; }));
    m((e) => { expect(e.currentTime).to.equal(2.5); expect(e.paused).to.equal(true); });
    m((e) => { e.currentTime = 0; e.playbackRate = 2; return e.play(); });
    cy.wait(1200);
    m((e) => expect(e.currentTime, "twice as fast").to.be.within(1.6, 3));
  });

  it("ends, and plays again from the start", () => {
    open("xvid-mp3.avi");
    loaded();
    m((e) => { e.currentTime = 3.2; return e.play(); });
    media().should((e) => expect((e[0] as Media).ended).to.equal(true));
    m((e) => expect(e.paused).to.equal(true));
    m((e) => e.play());
    cy.wait(700);
    m((e) => expect(e.currentTime).to.be.within(0.1, 2));
  });

  it("takes the bar's buttons and the keyboard", () => {
    open("silent.avi");
    loaded();
    media().should((e) => expect((e[0] as Media).paused, "autoplays without sound").to.equal(false));
    cy.get(".ot-media-barbtn").first().click();
    m((e) => expect(e.paused).to.equal(true));
    cy.get("body").trigger("keydown", { key: "End" });
    m((e) => expect(e.currentTime).to.be.closeTo(4, 0.1));
    cy.get("body").trigger("keydown", { key: "Home" });
    m((e) => expect(e.currentTime).to.equal(0));
  });

  it("offers both sound tracks and switches", () => {
    open("two-audio.avi");
    loaded();
    cy.get('.ot-media-barbtn[title="Audio"], .ot-media-barbtn[aria-label*="udio"]').filter(":visible").first().click();
    cy.get(".ot-media-menu:visible button").should("have.length", 2).last().click();
    m((e) => e.play());
    cy.wait(900);
    m((e) => expect(e.currentTime).to.be.greaterThan(0.3));
  });

  it("shows a plain subtitle file", () => {
    open("xvid-mp3.avi");
    loaded();
    cy.get('#player input[type="file"]').selectFile({ contents: Cypress.Buffer.from("1\n00:00:00,000 --> 00:00:03,900\nHello <i>there</i>\n"), fileName: "a.srt" }, { force: true });
    cy.get(".ot-media-cues", { timeout: 8000 }).should("contain", "Hello there");
    m((e) => { e.currentTime = 3.95; });
    cy.get(".ot-media-cues").should("not.contain", "Hello");
  });

  it("goes by the bytes, not the name", () => {
    open("avi-named.mp4");
    loaded();
    open("mp4-named.avi");
    cy.get("#player video", { timeout: 20000 }).should((e) => expect((e[0] as HTMLVideoElement).readyState).to.be.gte(2));
  });

  it("says so when the file is broken", () => {
    open("broken.avi");
    cy.get(".ot-media-msg", { timeout: 20000 }).should("contain", "not supported");
  });

  it("leaves nothing running when another file opens", () => {
    open("xvid-mp3.avi");
    loaded();
    cy.get("#file").selectFile(DIR + "wmv2-wma.wmv", { force: true });
    loaded();
    cy.get("#player .ot-media-canvas").should("have.length", 1);
  });
});
