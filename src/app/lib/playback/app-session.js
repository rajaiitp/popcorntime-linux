(function (App) {
    'use strict';

    // Connects the player-independent PlaybackSession (lib/playback/session.js) to the app.
    var PlaybackSession = require('./lib/playback/session').PlaybackSession;

    App.PlaybackSession = {
        create: function (model) {
            return new PlaybackSession(model, {
                settings: {
                    get: function (key) { return Settings[key]; },
                    set: function (key, value) { AdvSettings.set(key, value); }
                },
                get trakt() { return App.Trakt; },
                vent: App.vent,
                makeModel: function (attrs) { return new Backbone.Model(attrs); },
                log: { info: win.info, error: win.error }
            });
        }
    };
})(window.App);
