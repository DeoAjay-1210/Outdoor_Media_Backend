const jwt = require("jsonwebtoken");
const { blockReadOnlyPhone } = require("./readOnlyPhones");

const protect = (req, res, next) => {
  let token;

  if (
    req.headers.authorization &&
    req.headers.authorization.startsWith("Bearer")
  ) {
    try {
      token = req.headers.authorization.split(" ")[1];

      const decoded = jwt.verify(
        token,
        process.env.JWT_SECRET
      );

       req.user = {
        userId: decoded.id,
        userType: decoded.userType,
        userName: decoded.userName, // Get name directly from token
        userPhone: decoded.userPhone || "", // ✅ NEW
      };
    } catch (error) {
      return res.status(401).json({
        success: false,
        message: "Invalid token"
      });
    }

    // ✅ NEW — userType 7 (Site Executive): deny ALL protected APIs by default,
    // matching exact route paths without the query string.
    if (Number(req.user.userType) === 7) {
      const rawUrl = req.originalUrl || req.url || req.path || "";
      const pathWithoutQuery = rawUrl.split("?")[0].toLowerCase();
      const allowedSiteExecPaths = [
        "/fcm/token",
        "/fcm/remove-token",
        "/admin/fcm/token",
        "/admin/fcm/remove-token",
        "/change-pin",
        "/admin/change-pin",
        "/profile",
        "/admin/profile",
        "/logout",
        "/admin/logout",
        "/admin/recce/list",
      ];
      const isAllowed = allowedSiteExecPaths.some(
        (allowed) => pathWithoutQuery === allowed || pathWithoutQuery.endsWith(allowed)
      ) || pathWithoutQuery.startsWith("/admin/recce");
      if (!isAllowed) {
        return res.status(403).json({
          success: false,
          message: "Access forbidden: Site Executive is restricted from accessing RMS APIs."
        });
      }
    }

    // ✅ NEW — view-only phones (READ_ONLY_PHONES) cannot save on live
    return blockReadOnlyPhone(req, res)
      .then((blocked) => {
        if (!blocked) next();
      })
      .catch(() => next());
  }

  if (!token) {
    return res.status(401).json({
      success: false,
      message: "No token provided"
    });
  }
};

module.exports = protect;