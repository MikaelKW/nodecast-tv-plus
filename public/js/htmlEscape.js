/**
 * Text that comes from sources, guides, identity providers or accounts is
 * inserted into HTML templates only through escapeHtml(), so it always
 * displays as text and can never add elements or attributes. The result is
 * safe in element content and in quoted attribute values.
 */
(function (scope) {
    const ENTITIES = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
        '`': '&#96;'
    };

    function escapeHtml(value) {
        if (value === null || value === undefined) return '';
        return String(value).replace(/[&<>"'`]/g, character => ENTITIES[character]);
    }

    /**
     * A value for a quoted attribute selector, such as
     * `[data-channel-id="${escapeSelectorValue(id)}"]`. Provider identifiers
     * and group names may contain quotes or backslashes.
     */
    function escapeSelectorValue(value) {
        const text = value === null || value === undefined ? '' : String(value);
        if (scope.CSS && typeof scope.CSS.escape === 'function') return scope.CSS.escape(text);
        return text.replace(/[\\"]/g, '\\$&').replace(/[\r\n\f]/g, character => `\\${character.charCodeAt(0).toString(16)} `);
    }

    scope.escapeHtml = escapeHtml;
    scope.escapeSelectorValue = escapeSelectorValue;
    if (typeof module !== 'undefined' && module.exports) module.exports = { escapeHtml, escapeSelectorValue };
})(typeof window !== 'undefined' ? window : globalThis);
