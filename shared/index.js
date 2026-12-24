// Code used by more than one service. Services import it as "@contentstudio/shared".

module.exports = {
  ...require("./piece-key"),
  ...require("./jobs"),
  ...require("./media"),
  ...require("./folders"),
  ...require("./completion"),
  ...require("./automation-config"),
  ...require("./group-rotation"),
};
