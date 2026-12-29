const PACKET_SIZE = 188;
const SERVICE_TABLE_PID = 0x11;
const VIDEO_PID = 0x100;

/**
 * Cut an MPEG-TS file written by FFmpeg at its sixteenth video frame, just
 * after the first keyframe, as a recording cut from a broadcast starts.
 * The service table is left out: the static FFmpeg 7.0.2 build that
 * ffmpeg-static installs on Linux crashes on input that has one.
 */
function cutAfterKeyframe(stream) {
    const packets = [];
    let frames = 0;
    for (let offset = 0; offset + PACKET_SIZE <= stream.length; offset += PACKET_SIZE) {
        const header = stream.readUInt16BE(offset + 1);
        const pid = header & 0x1fff;
        // The payload start flag marks the first packet of each frame.
        if (pid === VIDEO_PID && (header & 0x4000)) frames += 1;
        if (frames > 15 && pid !== SERVICE_TABLE_PID) {
            packets.push(stream.subarray(offset, offset + PACKET_SIZE));
        }
    }
    if (packets.length === 0) throw new Error('The recording has too few video frames.');
    return Buffer.concat(packets);
}

module.exports = { cutAfterKeyframe };
