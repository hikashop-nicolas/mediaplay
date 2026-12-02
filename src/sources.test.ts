import { describe, expect, it } from "vitest";
import { entriesFromFiles, entriesFromPlaylist, fileFinder, isAudioName, isMediaName, playlistFromEntries } from "./sources";

/** A File that claims a place inside a picked folder, as the browser's folder input does. */
function file(name: string, folder = ""): File {
  const f = new File(["x"], name);
  if (folder) Object.defineProperty(f, "webkitRelativePath", { value: `${folder}/${name}` });
  return f;
}

describe("a folder or a pile of files", () => {
  it("keeps the media, in the order a person counts, and drops the rest", () => {
    const entries = entriesFromFiles([
      file("ep10.mkv", "Show"),
      file("cover.jpg", "Show"),
      file("ep2.mkv", "Show"),
      file("notes.txt", "Show"),
      file("Ep1.mkv", "Show"),
    ]);
    expect(entries.map((e) => e.title)).toEqual(["Ep1.mkv", "ep2.mkv", "ep10.mkv"]);
  });

  it("knows sound from picture by name", () => {
    expect(isMediaName("a.FLAC")).toBe(true);
    expect(isMediaName("a.pdf")).toBe(false);
    expect(isAudioName("a.mp3")).toBe(true);
    expect(isAudioName("a.mkv")).toBe(false);
  });

  it("remembers where each entry came from, for saving the queue again", () => {
    const [a] = entriesFromFiles([file("one.mp3", "Album")]);
    expect(a!.source).toBe("Album/one.mp3");
    const [b] = entriesFromPlaylist([{ path: "..\\x\\two.mp3", title: "Two" }], () => undefined);
    expect(b!.source).toBe("..\\x\\two.mp3");
  });

  it("gives the player the file itself, with a type, when the entry's turn comes", async () => {
    const [entry] = entriesFromFiles([file("movie.mkv")]);
    const source = await entry!.load();
    expect(source.blob).toBeInstanceOf(File);
    expect(source.mime).toBe("video/x-matroska");
    expect(entry!.audio).toBe(false);
  });
});

describe("what a playlist points at", () => {
  const album = [file("01 One.mp3", "Album"), file("02 Two.mp3", "Album"), file("art.jpg", "Album")];
  const list = file("mix.m3u8", "Album");
  const find = fileFinder([...album, list], "Album/mix.m3u8");

  it("finds a file beside the playlist", () => {
    expect(find("01 One.mp3")?.name).toBe("01 One.mp3");
    expect(find("./02 Two.mp3")?.name).toBe("02 Two.mp3");
  });

  it("finds it however the playlist spells the separators and the case", () => {
    expect(find(".\\01 one.MP3")?.name).toBe("01 One.mp3");
  });

  it("finds a file by name when the playlist was written somewhere else", () => {
    expect(find("C:\\Users\\me\\Music\\Album\\02 Two.mp3")?.name).toBe("02 Two.mp3");
    expect(find("/home/me/Music/01 One.mp3")?.name).toBe("01 One.mp3");
  });

  it("does not guess when two files share the name", () => {
    const twin = fileFinder([file("a.mp3", "X"), file("a.mp3", "Y")], "X/list.m3u");
    expect(twin("elsewhere/a.mp3")).toBeUndefined();
    expect(twin("a.mp3")?.webkitRelativePath).toBe("X/a.mp3");
  });

  it("finds nothing for a file that is not there", () => {
    expect(find("missing.mp3")).toBeUndefined();
  });

  it("keeps every line of the playlist, marking what cannot play", async () => {
    const entries = entriesFromPlaylist(
      [
        { path: "01 One.mp3", title: "First", artist: "Band", duration: 61 },
        { path: "gone.mp3" },
        { path: "https://example.test/live.mp3", title: "Radio" },
      ],
      find,
    );
    expect(entries.map((e) => e.unavailable)).toEqual([undefined, "missing", "remote"]);
    expect(entries[0]).toMatchObject({ title: "First", artist: "Band", duration: 61 });
    expect((await entries[0]!.load()).blob).toBeInstanceOf(File);
    expect(entries[1]!.title).toBe("gone.mp3");
    expect((await entries[2]!.load()).url).toBe("https://example.test/live.mp3");
  });
});

describe("files that are produced when their turn comes", () => {
  it("gives the player whatever the source loads, and only then", async () => {
    let loads = 0;
    const lazy = {
      name: "song.flac",
      type: "audio/flac",
      load: async () => {
        loads++;
        return new Blob(["x"]);
      },
    };
    const [entry] = entriesFromFiles([lazy]);
    expect(loads, "nothing read while the queue is built").toBe(0);
    const source = await entry!.load();
    expect(loads).toBe(1);
    expect(source).toMatchObject({ mime: "audio/flac", filename: "song.flac" });
    expect(source.blob).toBeInstanceOf(Blob);
  });

  it("finds a playlist's lines among such sources", () => {
    const find = fileFinder([{ name: "a.mp3" }, { name: "b.mp3" }]);
    expect(find("sub/b.mp3")?.name).toBe("b.mp3");
  });
});

describe("saving a queue as a playlist", () => {
  it("drops the picked folder's name so the playlist travels with the folder", () => {
    const entries = entriesFromFiles([file("02 Two.mp3", "Album"), file("01 One.mp3", "Album")]);
    expect(playlistFromEntries(entries).map((e) => e.path)).toEqual(["01 One.mp3", "02 Two.mp3"]);
  });

  it("keeps the title it read from the tags, and the length", () => {
    const [entry] = entriesFromFiles([file("01 One.mp3", "Album")]);
    entry!.title = "A Real Title";
    entry!.artist = "Band";
    entry!.duration = 61;
    expect(playlistFromEntries([entry!])).toEqual([{ path: "01 One.mp3", title: "A Real Title", artist: "Band", duration: 61 }]);
  });

  it("keeps a path a playlist wrote itself, and files picked one by one", () => {
    const entries = [
      ...entriesFromPlaylist([{ path: "C:\\Music\\a.mp3" }, { path: "https://example.test/r.mp3", title: "Radio" }], () => undefined),
      ...entriesFromFiles([file("loose.mp3")]),
    ];
    expect(playlistFromEntries(entries).map((e) => e.path)).toEqual(["C:\\Music\\a.mp3", "https://example.test/r.mp3", "loose.mp3"]);
  });
});

describe("DVD pieces", () => {
  const f = (p: string) => Object.assign(new File([p], p.split("/").pop()!), { webkitRelativePath: p });
  it("joins a film's pieces, in order, and leaves the menus out", async () => {
    const got = entriesFromFiles(["D/VIDEO_TS/VTS_01_2.VOB", "D/VIDEO_TS/VIDEO_TS.VOB", "D/VIDEO_TS/VTS_01_0.VOB", "D/VIDEO_TS/VTS_01_1.VOB", "D/VIDEO_TS/VTS_02_1.VOB"].map(f));
    expect(got.map((e) => [e.title, e.parts])).toEqual([["VTS_01_1.VOB", 2], ["VTS_02_1.VOB", undefined]]);
    const src = await got[0]!.load();
    expect(await src.blob!.text()).toBe("D/VIDEO_TS/VTS_01_1.VOBD/VIDEO_TS/VTS_01_2.VOB");
  });
  it("keeps a menu that is all there is", () => expect(entriesFromFiles([f("VTS_01_0.VOB")]).length).toBe(1));
});
