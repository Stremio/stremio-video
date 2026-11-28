// Returns whether ASS drawing mode is on after an override block, given
// whether it was on before. Text drawn with \p1 or higher is vector shapes,
// not dialogue, so plain text renderers skip it until \p0.
function updateASSDrawing(tags, drawing) {
    var drawingPattern = /\\p(\d+)/ig;
    var match;
    while ((match = drawingPattern.exec(tags)) !== null) {
        drawing = parseInt(match[1], 10) > 0;
    }
    return drawing;
}

module.exports = updateASSDrawing;
