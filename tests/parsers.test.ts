import { describe, expect, test } from 'bun:test';
import { convertSubtitlesToSrt, vttToSrt } from '../src/utils/vttToSrt';
import { parseHlsMasterPlaylist, parseHlsMediaPlaylist } from '../src/utils/hlsParser';
import { buildDetectedTrack, classifyMediaUrl, extractFilename } from '../src/utils/trackClassifier';
import { detectLanguageFromText, extractSrtPreviews } from '../src/utils/languageDetect';

describe('vttToSrt & convertSubtitlesToSrt', () => {
  test('converts WebVTT with headers, NOTE, STYLE, cue settings, and HTML tags to clean SRT', () => {
    const vtt = `WEBVTT
Kind: captions
Language: en

STYLE
::cue { color: white; }

NOTE This is a comment block

cue-1
00:01.250 --> 00:04.500 align:start position:0%
<v Chair><i>Good morning,</i> delegates &amp; guests.</v>

01:02:03.050 --> 01:02:06.900
<c.yellow>Thank you</c> for <01:02:04.000>joining.`;

    const srt = vttToSrt(vtt);
    expect(srt).toBe(
      [
        '1',
        '00:00:01,250 --> 00:00:04,500',
        'Good morning, delegates & guests.',
        '',
        '2',
        '01:02:03,050 --> 01:02:06,900',
        'Thank you for joining.',
      ].join('\n')
    );
  });

  test('parses WebVTT with X-TIMESTAMP-MAP and no blank line after header', () => {
    const vtt = `WEBVTT
X-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000
00:00:02.000 --> 00:00:05.000
The meeting is called to order.`;
    expect(vttToSrt(vtt)).toBe('1\n00:00:02,000 --> 00:00:05,000\nThe meeting is called to order.');
  });

  test('deduplicates identical consecutive cues across HLS VTT segment boundaries', () => {
    const vtt = `WEBVTT

00:00:05.000 --> 00:00:08.000
Welcome to the General Assembly.

WEBVTT

00:00:05.000 --> 00:00:08.000
Welcome to the General Assembly.

00:00:08.500 --> 00:00:11.000
We begin with item one.`;
    expect(vttToSrt(vtt)).toBe(
      [
        '1',
        '00:00:05,000 --> 00:00:08,000',
        'Welcome to the General Assembly.',
        '',
        '2',
        '00:00:08,500 --> 00:00:11,000',
        'We begin with item one.',
      ].join('\n')
    );
  });

  test('passes through plain SRT cleanly and normalizes sequential numbering', () => {
    const srtInput = `4\r\n00:00:10,000 --> 00:00:12,500\r\nFirst line.\r\n\r\n9\r\n00:00:13,000 --> 00:00:15,200\r\nSecond line.`;
    const out = convertSubtitlesToSrt(srtInput, 'srt');
    expect(out).toBe(
      [
        '1',
        '00:00:10,000 --> 00:00:12,500',
        'First line.',
        '',
        '2',
        '00:00:13,000 --> 00:00:15,200',
        'Second line.',
      ].join('\n')
    );
  });

  test('converts TTML captions to SRT', () => {
    const ttml = `<?xml version="1.0" encoding="utf-8"?>
<tt><body begin="0s"><div>
  <p begin="00:00:02.000" end="00:00:05.500">Opening statement.<br/>Second line.</p>
</div></body></tt>`;
    const out = convertSubtitlesToSrt(ttml, 'ttml');
    expect(out).toBe('1\n00:00:02,000 --> 00:00:05,500\nOpening statement.\nSecond line.');
  });

  test('converts JSON caption arrays to SRT', () => {
    const json = JSON.stringify({
      cues: [
        { start: 1.5, end: 4.0, text: 'Madame President,' },
        { start: 4.2, duration: 2.8, text: 'we welcome this resolution.' },
      ],
    });
    const out = convertSubtitlesToSrt(json, 'json');
    expect(out).toBe(
      [
        '1',
        '00:00:01,500 --> 00:00:04,000',
        'Madame President,',
        '',
        '2',
        '00:00:04,200 --> 00:00:07,000',
        'we welcome this resolution.',
      ].join('\n')
    );
  });
});

describe('hlsParser', () => {
  test('extracts labeled AUDIO and SUBTITLES tracks from HLS master playlist', () => {
    const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="en",NAME="English",DEFAULT=YES,URI="audio/en/index.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="uk",NAME="Ukrainian",URI="audio/uk/index.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",LANGUAGE="und",NAME="Russian",URI="audio/ru/index.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="fr",NAME="French",URI="subs/fr.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO="audio",SUBTITLES="subs"
video/720p.m3u8`;

    const tracks = parseHlsMasterPlaylist(master, 'https://cdn.webtv.un.org/live/master.m3u8');
    expect(tracks).toHaveLength(5);
    expect(tracks[0].kind).toBe('audio');
    expect(tracks[0].language).toBe('en');
    expect(tracks[0].url).toBe('https://cdn.webtv.un.org/live/audio/en/index.m3u8');
    expect(tracks[1].language).toBe('uk');
    expect(tracks[2].language).toBe('ru');
    expect(tracks[3].kind).toBe('subtitle');
    expect(tracks[3].language).toBe('fr');
    expect(tracks[4].kind).toBe('video');
    expect(tracks[4].url).toBe('https://cdn.webtv.un.org/live/video/720p.m3u8');
  });

  test('detects DRM and resolves fMP4 init + segment URLs in media playlist', () => {
    const drmPlaylist = `#EXTM3U
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key"
#EXTINF:6.0,
seg1.ts`;
    const drmInfo = parseHlsMediaPlaylist(drmPlaylist, 'https://cdn.example.com/a/prog.m3u8');
    expect(drmInfo.hasDrm).toBe(true);
    expect(drmInfo.drmMethod).toBe('SAMPLE-AES');

    const clearPlaylist = `#EXTM3U
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4.0,
seg001.m4s
#EXTINF:4.0,
seg002.m4s`;
    const clearInfo = parseHlsMediaPlaylist(clearPlaylist, 'https://cdn.example.com/a/prog.m3u8');
    expect(clearInfo.hasDrm).toBe(false);
    expect(clearInfo.fileExtension).toBe('m4a');
    expect(clearInfo.initSegmentUrl).toBe('https://cdn.example.com/a/init.mp4');
    expect(clearInfo.segmentUrls).toEqual([
      'https://cdn.example.com/a/seg001.m4s',
      'https://cdn.example.com/a/seg002.m4s',
    ]);
  });
});

describe('trackClassifier', () => {
  test('classifies subtitles, HLS, audio, and ignores segment noise', () => {
    expect(classifyMediaUrl('https://cdn.un.org/captions/en.vtt')).toEqual({
      kind: 'subtitle',
      format: 'vtt',
    });
    expect(classifyMediaUrl('https://cdn.un.org/hls/seg_00042.ts')).toBeNull();
    expect(classifyMediaUrl('https://cdn.un.org/hls/master.m3u8')?.format).toBe('m3u8');
    // Regression: "access" / "account" contains "cc" — must NOT be misclassified as subtitle!
    expect(
      classifyMediaUrl('https://cfvod.kaltura.com/hls/p/2503451/access/index.m3u8')?.kind
    ).toBe('audio');

    const track = buildDetectedTrack('https://cdn.un.org/subtitles/uk_captions.vtt', 'webRequest');
    expect(track?.language).toBe('uk');
    expect(track?.label).toContain('Ukrainian (uk)');

    expect(extractFilename('https://cdn.un.org/hls/sub_fr/index.m3u8')).toBe('sub_fr/index.m3u8');
    expect(
      extractFilename('https://cdn.un.org/vtt/djJ8MjUwMzQ1MXzgGZnqfi_4r5QkzGGYywheB40hmjC_hu2cSl_i_K5KQo55OvYy')
    ).toBe('djJ8MjUwMzQ1MX…5KQo55OvYy');
  });
});

describe('languageDetect & preview', () => {
  test('detects UN languages + Ukrainian and Polish from subtitle text', () => {
    expect(detectLanguageFromText('Good morning, Madame President and members of the Security Council.')).toBe('en');
    expect(detectLanguageFromText('Merci, Monsieur le Président, pour cette intervention dans le Conseil.')).toBe('fr');
    expect(detectLanguageFromText('Дякую, пане Голово, за можливість виступити перед Радою Безпеки.')).toBe('uk');
    expect(detectLanguageFromText('Спасибо, господин Председатель, за предоставленное слово.')).toBe('ru');
    expect(detectLanguageFromText('Gracias, señor Presidente, por esta oportunidad en el Consejo.')).toBe('es');
    expect(detectLanguageFromText('شكراً سيدي الرئيس على إتاحة الفرصة للحديث.')).toBe('ar');
    expect(detectLanguageFromText('感谢主席先生给予发言机会。')).toBe('zh');
    expect(detectLanguageFromText('Dziękuję, Panie Przewodniczący, że możemy dzisiaj rozmawiać.')).toBe('pl');
  });

  test('extracts concise 1-line and 3-line previews from SRT', () => {
    const srt = `1
00:00:01,000 --> 00:00:03,000
Madame President, thank you.

2
00:00:03,500 --> 00:00:06,000
We welcome the briefing today.`;

    const res = extractSrtPreviews(srt);
    expect(res.preview).toBe('Madame President, thank you. We welcome the briefing to…');
    expect(res.previewFull).toBe('Madame President, thank you.\nWe welcome the briefing today.');
  });
});
