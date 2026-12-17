function makeRenditionNamesUnique(tracks) {
    var groups = new Map();
    tracks.forEach(function(track) {
        if (!groups.has(track.groupId)) {
            groups.set(track.groupId, { reserved: new Set(), seen: new Set() });
        }
        groups.get(track.groupId).reserved.add(track.name.toLowerCase());
    });

    tracks.forEach(function(track) {
        var group = groups.get(track.groupId);
        var name = track.name.toLowerCase();
        if (!group.seen.has(name)) {
            group.seen.add(name);
            return;
        }

        var number = 2;
        while (group.reserved.has(name + ' (' + number + ')')) {
            number++;
        }
        track.name += ' (' + number + ')';
        group.reserved.add(track.name.toLowerCase());
        if (track.attrs) {
            track.attrs.NAME = track.name;
        }
    });
}

module.exports = makeRenditionNamesUnique;
