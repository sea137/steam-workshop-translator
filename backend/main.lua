local millennium = require("millennium")
local logger = require("logger")
require("translator")

return {
    on_load = function()
        pcall(appendRuntimeLog, "\n" .. os.date("!%Y-%m-%dT%H:%M:%SZ") .. " [INFO] plugin.load version=0.4.2\n")
        logger:info("HaijingTools 0.4.2 ready")
        millennium.ready()
    end,
    on_unload = function()
        pcall(appendRuntimeLog, os.date("!%Y-%m-%dT%H:%M:%SZ") .. " [INFO] plugin.unload\n")
    end
}
