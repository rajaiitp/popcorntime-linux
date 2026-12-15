(function (App) {
    'use strict';

    var readdirp = require('readdirp');
    var collection = App.Device.Collection;

    var players = {
        'VLC': {
            type: 'vlc',
            cmd: '/Contents/MacOS/VLC',
            switches: '--no-video-title-show',
            subswitch: '--sub-file=',
            fs: '-f',
            stop: 'vlc://quit',
            pause: 'vlc://pause',
            filenameswitch: '--meta-title='
        },
        'Fleex player': {
            type: 'fleex-player',
            cmd: '/Contents/MacOS/Fleex player',
            filenameswitch: '-file-name '
        },
        'MPlayer': {
            type: 'mplayer',
            cmd: 'mplayer',
            switches: '--really-quiet',
            subswitch: '-sub ',
            fs: '-fs',
        },
        'MPlayerX': {
            type: 'mplayer',
            cmd: '/Contents/MacOS/MPlayerX',
            switches: '-font "/Library/Fonts/Arial Bold.ttf"',
            urlswitch: '-url ',
            subswitch: '-sub ',
            fs: '-fs',
        },
        'MPlayer OSX Extended': {
            type: 'mplayer',
            cmd: '/Contents/Resources/Binaries/mpextended.mpBinaries/Contents/MacOS/mplayer',
            switches: '-font "/Library/Fonts/Arial Bold.ttf"',
            subswitch: '-sub ',
            fs: '-fs',
        },
        'IINA': {
            type: 'iina',
            cmd: '/Contents/MacOS/iina-cli',
            subswitch: '--mpv-sub-file=',
            fs: '--mpv-fs',
        },
        'Bomi': {
            type: 'bomi',
            switches: '',
            subswitch: '--set-subtitle ',
            fs: '--action window/enter-fs'
        },
        // mpv has its own device (lib/device/mpv.js), driven over IPC
        'mpvnet': {
            type: 'mpvnet',
            switches: '--no-terminal',
            subswitch: '--sub-files=',
            fs: '-fs',
            filenameswitch: '--force-media-title='
        },
        'MPC-HC': {
            type: 'mpc-hc',
            switches: '',
            subswitch: '/sub ',
            fs: '/fullscreen'
        },
        'MPC-HC64': {
            type: 'mpc-hc',
            switches: '',
            subswitch: '/sub ',
            fs: '/fullscreen'
        },
        'MPC-BE': {
            type: 'mpc-be',
            switches: '',
            subswitch: '/sub ',
            fs: '/fullscreen'
        },
        'MPC-BE64': {
            type: 'mpc-be',
            switches: '',
            subswitch: '/sub ',
            fs: '/fullscreen'
        },
        'SMPlayer': {
            type: 'smplayer',
            switches: '',
            subswitch: '-sub ',
            fs: '-fs',
            stop: 'smplayer -send-action quit',
            pause: 'smplayer -send-action pause'
        },
        'BSPlayer': {
            type: 'bsplayer',
            switches: '',
            subswitch: '',
            fs: '-fs'
        },
        'PotPlayerMini64': {
            type: 'potplayer',
            switches: '',
            subswitch: '/sub='
        }
    };

    /* map name back into the object as we use it in match */
    _.each(players, function (v, k) {
        players[k].name = k;
    });

    extPlayerlst = Object.getOwnPropertyNames(players).join(', ')
        .replace(/MPC-HC64, |MPC-BE64, |Mini64/gi, '')
        .replace('Extended', 'Ext.')
        .replace('mpvnet', 'mpv.net')
        .replace(/,([^,]*)$/, ' &$1')
    ;

    function getPlayerName(loc) {
        return path.basename(loc).replace(path.extname(loc), '');
    }

    function getPlayerSubSwitch(loc) {
        var name = getPlayerName(loc);
        return players[name].subswitch || '';
    }

    function getPlayerFilenameSwitch(loc) {
        var name = getPlayerName(loc);
        return players[name].filenameswitch || '';
    }

    function getPlayerUrlSwitch(loc) {
        var name = getPlayerName(loc);
        return players[name].urlswitch || '';
    }

    function getPlayerCmd(loc) {
        var name = getPlayerName(loc);
        return players[name].cmd;
    }

    function getPlayerSwitches(loc) {
        var name = getPlayerName(loc);
        return players[name].switches || '';
    }

    function getPlayerFS(loc) {
        var name = getPlayerName(loc);
        return players[name].fs || '';
    }

    // Split a switches string into arguments: whitespace separates, double quotes group.
    function splitArgs(str) {
        var out = [], re = /"([^"]*)"|(\S+)/g, m;
        while ((m = re.exec(str || '')) !== null) {
            out.push(m[1] !== undefined ? m[1] : m[2]);
        }
        return out;
    }

    // An option and its value: '--sub-file=' joins them, '-sub ' (trailing space) keeps two
    // arguments, '' means the bare value.
    function optionArgs(sw, value) {
        if (!sw) {
            return [value];
        }
        if (/\s$/.test(sw)) {
            return splitArgs(sw).concat([value]);
        }
        return [sw + value];
    }

    class ExtPlayer extends App.Device.Loaders.Device {
        constructor(attrs) {
            super(Object.assign({
                type: 'ext-app',
                name: i18n.__('External Player'),
            }, attrs));
        }

        play(streamModel) {
            // Arguments are passed as a list (no shell), so file names can't break the command.
            var id = this.get('id');
            var url = streamModel.attributes.src;
            var cmd = this.get('path'), pre = [];
            // VLC installed with Flatpak
            if (cmd.includes('/flatpak/app/org.videolan.VLC/')) {
                cmd = '/usr/bin/flatpak';
                pre = ['run', 'org.videolan.VLC'];
            }
            var switches = splitArgs(getPlayerSwitches(id));

            var subArgs = [];
            var subtitle = streamModel.attributes.subFile || '';
            if (subtitle !== '') {
                if (id === 'MPlayer OSX Extended') {
                    //detect charset
                    var dataBuff = fs.readFileSync(subtitle);
                    var detectedEncoding = charsetDetect.detect(dataBuff).encoding;
                    if (detectedEncoding.toLowerCase() === 'utf-8') {
                        subArgs.push('-utf8');
                    }
                }
                subArgs = subArgs.concat(optionArgs(getPlayerSubSwitch(id), subtitle));
            }
            // Start player fullscreen if available and asked
            var fsArgs = getPlayerFS(id) !== '' && Settings.alwaysFullscreen ? splitArgs(getPlayerFS(id)) : [];
            var nameArgs = [];
            if (getPlayerFilenameSwitch(id) !== '') {
                var videoFile = streamModel.attributes.torrentModel.get('video_file');
                nameArgs = videoFile ? optionArgs(getPlayerFilenameSwitch(id), videoFile.name) : [];
            }
            var urlArgs = optionArgs(getPlayerUrlSwitch(id), url);
            // BSPlayer need to receive arguments in specific order (1st: url, 2nd: sub, ...)
            var args = id === 'BSPlayer' ? urlArgs.concat(subArgs, fsArgs, switches)
                : switches.concat(subArgs, fsArgs, nameArgs, urlArgs);
            args = pre.concat(args);
            win.info('Launching External Player: ' + cmd + ' ' + JSON.stringify(args));
            var self = this;
            var proc = child.spawn(cmd, args, { stdio: 'ignore' });
            this.proc = proc;
            this.stoppedByApp = false;
            var ended = false;
            var onEnd = function () {
                if (ended) {
                    return;
                }
                ended = true;
                if (self.proc === proc) {
                    self.proc = null;
                }
                if (id === 'Bomi' || self.stoppedByApp) {
                    // Bomi may hand the file to an instance already running and exit at once;
                    // after Stop in the app, the app has closed the stream itself
                    return;
                }
                App.vent.trigger('player:close');
                App.vent.trigger('stream:stop');
                App.vent.trigger('preload:stop');
            };
            proc.on('error', function (err) {
                win.error('External player could not start:', err);
                onEnd();
            });
            proc.on('exit', onEnd);
        }

        pause() {}

        unpause() {}

        // The app's Stop/Cancel closes the player too.
        stop() {
            this.stoppedByApp = true;
            if (this.proc && this.proc.exitCode === null) {
                this.proc.kill();
            }
        }

        // These players can't be controlled once started; the app's buttons do nothing.
        forward() {}

        backward() {}

        seekBy() {}

        seekTo() {}

        seekPercentage() {}

        updateStatus() {}

        static scan() {
            let searchPaths = [];

            let addPath = function (path) {
                if (fs.existsSync(path)) {
                    searchPaths.push(path);
                }
            };

            switch (process.platform) {
                case 'linux':
                    process.env.PATH.split(path.delimiter).forEach(addPath);
                    addPath('/snap/bin');
                    addPath('/var/lib/flatpak/app/org.videolan.VLC/current/active'); //Fedora Flatpak VLC Dir
                    addPath(process.env.HOME + '/.nix-profile/bin'); // NixOS
                    addPath('/run/current-system/sw/bin'); // NixOS
                    break;
                case 'darwin':
                    process.env.PATH.split(path.delimiter).forEach(addPath); //for brew
                    // apps opened from Finder get a minimal PATH: name Homebrew and MacPorts
                    addPath('/opt/homebrew/bin');
                    addPath('/usr/local/bin');
                    addPath('/opt/local/bin');
                    addPath('/Applications');
                    addPath(process.env.HOME + '/Applications');
                    break;
                case 'win32':
                    addPath(process.env.SystemDrive + '\\Program Files\\');
                    addPath(process.env.SystemDrive + '\\Program Files (x86)\\');
                    addPath(process.env.LOCALAPPDATA + '\\Apps\\2.0\\');
                    break;
            }

            var birthtimes = {};

            async.each(searchPaths, function (folderName, pathcb) {
                folderName = path.resolve(folderName);
                win.info('Scanning: ' + folderName);
                var fileStream = readdirp({
                    root: folderName,
                    depth: 3
                });
                fileStream.on('data', function (d) {
                    var app = d.name.replace('.app', '').replace('.exe', '').toLowerCase();
                    var match = _.filter(players, function (v, k) {
                        return k.toLowerCase() === app;
                    });

                    if (match.length) {
                        match = match[0];
                        var birthtime = d.stat.birthtime;
                        var previousBirthTime = birthtimes[match.name];
                        if (!previousBirthTime || birthtime > previousBirthTime) {
                            if (!previousBirthTime) {
                                collection.add(new ExtPlayer({
                                    id: match.name,
                                    type: 'external-' + match.type,
                                    name: match.name,
                                    path: d.fullPath
                                }));
                                win.info('Found External Player: ' + match.name + ' in ' + d.fullParentDir);
                            } else {
                                collection.findWhere({
                                    id: match.name
                                }).set('path', d.fullPath);
                                win.info('Updated External Player: ' + app + ' with more recent version found in ' + d.fullParentDir);
                            }
                            birthtimes[match.name] = birthtime;
                        }
                    }
                });
                fileStream.on('end', function () {
                    pathcb();
                });
            }, function (err) {
                if (err) {
                    win.error('External Player Scan:', err);
                } else {
                    win.info('External Player Scan: Completed');
                }
            });
        }
    }

    App.Device.Loaders.ExtPlayer = ExtPlayer;
})(window.App);
