const HTTP_RECONNECT_ARGS = Object.freeze([
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    // The bundled FFmpeg reliably supports status-code families for server
    // errors. Authentication/provider rejections are retried once by the
    // session lifecycle instead of looping inside FFmpeg.
    '-reconnect_on_http_error', '5xx',
    '-reconnect_delay_max', '10'
]);

function appendHttpReconnectArgs(args) {
    args.push(...HTTP_RECONNECT_ARGS);
    return args;
}

// A provider recording starts at the requested minute, not at a keyframe. With
// keyframes several seconds apart, the ordinary limits can end before the first
// one, and FFmpeg then fails without knowing the video size. It stops reading
// as soon as the streams are known, so the higher limits only cost time when
// they are needed.
const ARCHIVE_PROBE_SIZE = 20000000;
const ARCHIVE_ANALYZE_DURATION = 10000000;

function isArchiveUrl(url) {
    try {
        return new URL(url).pathname.split('/').includes('timeshift');
    } catch {
        return false;
    }
}

/** FFmpeg input analysis limits, raised for provider recordings. */
function inputAnalysisArgs(url, probeSize, analyzeDuration) {
    const archive = isArchiveUrl(url);
    return [
        '-probesize', String(archive ? Math.max(probeSize, ARCHIVE_PROBE_SIZE) : probeSize),
        '-analyzeduration', String(archive ? Math.max(analyzeDuration, ARCHIVE_ANALYZE_DURATION) : analyzeDuration)
    ];
}

module.exports = { HTTP_RECONNECT_ARGS, appendHttpReconnectArgs, inputAnalysisArgs, isArchiveUrl };
